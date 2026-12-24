import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { reviewPacketSchema, type ReviewPacket } from '../../../shared/reviewPacket'
import { wrapUntrustedCardData } from './criteria'
import {
  classifyOwnerSource,
  extractRelayedOwnerAnswers,
  inferCardKey,
  normalizeCommentsChronological,
  sanitizeRecorderName,
} from './history'
import { readLoggedRecommendations, type LoggedRecommendationEntry } from './recommendations'
import {
  DEFAULT_REVIEWER_MODEL,
  DEFAULT_REVIEWER_TIMEOUT_MS,
  QuotaRefusalError,
  ReviewerSecurityError,
  buildCodexExecArgs,
  buildSanitizedReviewerEnv,
  inspectReviewerSandboxConfig,
  isQuotaRefusalText,
} from './runner'
import {
  ownerNoteSchema,
  type InspectorVerdict,
  type OwnerNote,
  type RawWorkCardRecord,
  type RawWorkComment,
} from './types'

export const MAX_OWNER_NOTE_WORDS = 95
export const MAX_COMMENT_CHARS = 1800
export const OWNER_NOTE_EFFORT = 'low'

const FORBIDDEN_WORD_RE =
  /\b(?:packet|criterion|criteria|revision|scope|disposition|verdict|OMITTED|no-criteria)\b/i
const AC_ID_RE = /\bAC-\d+\b/i
const COMMIT_HASH_RE = /\b[0-9a-f]{7,40}\b/i
const FILE_PATH_RE = /(?:^|[\s"'`(])(?:\.{0,2}\/|~\/|[A-Za-z]:\\)[^\s"'`)]+|\/(?:[\w.-]+\/)+[\w.-]+|\b[\w.-]+\.(?:ts|tsx|js|mjs|cjs|json|md|yml|yaml)\b/
const COMMENT_NUMBER_RE = /\bcomments?\s*(?:id\s*)?#?\d+\b/i
const NUMBER_RE = /\d+(?:\.\d+)?/g
const PROMISE_RE = /\b(?:will|I'll|i will|going to|plan to|soon|later)\b/i
const QUESTIONISH_RE = /\?|^\s*(?:why|what|how|when|where|who|which)\b/i

export const ownerNoteDraftSchema = z.object({
  wanted: z.string(),
  works: z.string(),
  missing: z.string(),
  question: z.string().nullable(),
  agent_notes: z.string(),
  unanswered_owner_question: z.object({
    exact_words: z.string(),
    stands_in: z.string(),
  }).nullable(),
  odd_numbers: z.object({
    numbers_quoted: z.string(),
    why_they_do_not_fit: z.string(),
    question_to_the_team: z.string(),
  }).nullable(),
  ask_in_one_sentence: z.string(),
}).strict()
export type OwnerNoteDraft = z.infer<typeof ownerNoteDraftSchema>

export const ownerNoteReaderSchema = z.object({
  asked: z.string(),
  same_meaning: z.boolean(),
}).strict()
export type OwnerNoteReaderDraft = z.infer<typeof ownerNoteReaderSchema>

export interface OwnerNoteUsage {
  input_tokens: number
  output_tokens: number
}

export interface OwnerNoteModelRequest {
  model: string
  prompt: string
  schema: Record<string, unknown>
  env: Record<string, string>
  timeoutMs: number
}

export interface OwnerNoteModelResult<T> {
  draft: T
  usage?: OwnerNoteUsage
}

export type OwnerNoteInvoker = (args: OwnerNoteModelRequest) => Promise<OwnerNoteModelResult<OwnerNoteDraft>>
export type OwnerNoteReaderInvoker = (args: OwnerNoteModelRequest) => Promise<OwnerNoteModelResult<OwnerNoteReaderDraft>>

export interface OwnerNoteCommentInput {
  author: string
  date: string
  text: string
  cut: boolean
}

export interface OwnerNoteCardInput {
  cardKey: string
  title: string
  description: string
  ownerName: string | null
  comments: OwnerNoteCommentInput[]
  commentsCut: number
  contractOrDecisionQuestions: string[]
  cardText: string
}

export interface OwnerNoteJudgmentInput {
  action: InspectorVerdict['recommendation']['action']
  findings: InspectorVerdict['findings']
  next_step: string
  short_reason: string
  open_question: string | null
}

export interface WriteOwnerNoteOptions {
  model?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  invokeNote?: OwnerNoteInvoker
  invokeReader?: OwnerNoteReaderInvoker
}

export interface WriteOwnerNoteResult {
  note: OwnerNote
  verdict: InspectorVerdict
  calls: number
  seconds: number
  tokens: number
}

export function ownerFacingNoteText(note: OwnerNote): string {
  return [note.wanted, note.works, note.missing, note.question]
    .map(part => (part ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
}

export function ownerFacingRecommendationText(verdict: InspectorVerdict): string {
  return verdict.owner_note ? ownerFacingNoteText(verdict.owner_note) : verdict.short_reason
}

function countWords(text: string): number {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed.split(' ').length : 0
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function cardCorpus(input: OwnerNoteCardInput): string {
  return input.cardText
}

export function commentAuthorLabel(
  comment: RawWorkComment,
): string {
  const body = comment.body ?? ''
  const source = classifyOwnerSource(comment.author_id ?? '', body)
  if (source === 'owner-chatgpt' || source === 'owner-comment') return 'owner'
  if (/^Owner(?:\s+words)?:/im.test(body)) return 'owner'
  const receipt = body.match(/via Tin Star\s*\(([^)]+)\)/i)
  if (receipt && classifyOwnerSource(receipt[1]!, body) === 'owner-chatgpt') return 'owner'
  if (comment.author_id) return sanitizeRecorderName(comment.author_id, 'a mate')
  return 'a mate'
}

export function cutCommentText(text: string, maxChars = MAX_COMMENT_CHARS): { text: string; cut: boolean } {
  const normalized = text.replace(/\s+$/g, '')
  if (normalized.length <= maxChars) return { text: normalized, cut: false }
  return {
    text: `${normalized.slice(0, maxChars).trimEnd()} [cut; ${normalized.length - maxChars} characters omitted]`,
    cut: true,
  }
}

function decisionQuestionLines(record: RawWorkCardRecord): string[] {
  const raw = record.card.decision_questions
  if (!Array.isArray(raw)) {
    const text = typeof record.card.decision_text === 'string' ? record.card.decision_text.trim() : ''
    return text ? [text] : []
  }
  return raw.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const question = 'question' in item && typeof item.question === 'string' ? item.question.trim() : ''
    const answer = 'answer' in item && typeof item.answer === 'string' ? item.answer.trim() : ''
    if (!question) return []
    return [answer ? `${question} Answer: ${answer}` : question]
  })
}

export function buildOwnerNoteCardInput(
  record: RawWorkCardRecord,
  extras: { contractText?: string | null } = {},
): OwnerNoteCardInput {
  const title = record.card.name?.trim() || inferCardKey(record)
  const description = record.card.description?.trim() ?? ''
  const ownerName = record.card.owner?.trim() || null
  const ordered = normalizeCommentsChronological(record.comments)
  let commentsCut = 0
  const comments = ordered.map(comment => {
    const cut = cutCommentText(comment.body ?? '')
    if (cut.cut) commentsCut++
    return {
      author: commentAuthorLabel(comment),
      date: comment.created_at,
      text: cut.text,
      cut: cut.cut,
    }
  })
  const questions = [
    ...decisionQuestionLines(record),
    ...(extras.contractText?.trim() ? [extras.contractText.trim()] : []),
  ]
  const cardText = [
    title,
    description,
    ...ordered.map(comment => comment.body ?? ''),
    ...questions,
  ].join('\n')
  return {
    cardKey: inferCardKey(record),
    title,
    description,
    ownerName,
    comments,
    commentsCut,
    contractOrDecisionQuestions: questions,
    cardText,
  }
}

export function judgmentInputFromVerdict(verdict: InspectorVerdict): OwnerNoteJudgmentInput {
  return {
    action: verdict.recommendation.action,
    findings: verdict.findings,
    next_step: verdict.exception_record.proposed_next_action ?? verdict.proposed_verb,
    short_reason: verdict.short_reason,
    open_question: verdict.open_question,
  }
}

function judgmentCorpus(judgment: OwnerNoteJudgmentInput): string {
  return [
    judgment.action,
    judgment.next_step,
    judgment.short_reason,
    judgment.open_question ?? '',
    ...judgment.findings.map(finding => `${finding.note} ${finding.remaining_gap ?? ''}`),
  ].join('\n')
}

export function extractOwnerQuestions(card: OwnerNoteCardInput, comments: RawWorkComment[], ownerName?: string | null): Array<{
  exact_words: string
  stands_in: string
  index: number
}> {
  const found: Array<{ exact_words: string; stands_in: string; index: number }> = []
  const ownerAlt = ['owner', ownerName?.trim()].filter(Boolean).join('|')
  const relayAsk = new RegExp(
    `\\b(?:${ownerAlt}|Will)\\s+asks\\s*:\\s*["“]?([^"”\\n]+\\?)`,
    'i',
  )
  const verbatimAsk = /\bowner,\s*verbatim\s*:\s*["“]?([^"”\n]+\?)/i

  const consider = (text: string, standsIn: string, index: number, ownerish: boolean) => {
    if (!ownerish) return
    const sentences = text.split(/(?<=[?])\s+|\n+/).map(part => part.trim()).filter(Boolean)
    for (const sentence of sentences) {
      if (!QUESTIONISH_RE.test(sentence)) continue
      found.push({ exact_words: sentence.replace(/^["“]|["”]$/g, '').trim(), stands_in: standsIn, index })
    }
  }

  consider(card.description, 'description', -1, QUESTIONISH_RE.test(card.description) && /\b(?:why|please|owner)\b/i.test(card.description))

  comments.forEach((comment, index) => {
    const body = comment.body ?? ''
    const label = commentAuthorLabel(comment)
    const relayed = extractRelayedOwnerAnswers([comment], { ownerName, cardKey: card.cardKey })
    const relayMatch = body.match(relayAsk) ?? body.match(verbatimAsk)
    if (relayMatch?.[1]) {
      found.push({ exact_words: relayMatch[1].trim(), stands_in: `comment ${comment.created_at}`, index })
    }
    for (const record of relayed) {
      if (record.raw_quote && QUESTIONISH_RE.test(record.raw_quote)) {
        found.push({ exact_words: record.raw_quote.trim(), stands_in: `comment ${comment.created_at}`, index })
      }
    }
    consider(body, `comment ${comment.created_at}`, index, label === 'owner')
  })

  const seen = new Set<string>()
  return found.filter(item => {
    const key = normalizeSpace(item.exact_words).toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return card.cardText.includes(item.exact_words) || normalizeSpace(card.cardText).includes(normalizeSpace(item.exact_words))
  })
}

function laterCommentAnswers(question: string, later: RawWorkComment[]): boolean {
  const keys = normalizeSpace(question).toLowerCase().replace(/[?]/g, '').split(' ').filter(word => word.length > 3)
  if (keys.length === 0) return false
  for (const comment of later) {
    const body = normalizeSpace(comment.body ?? '')
    if (!body) continue
    if (body.includes('?')) continue
    const hits = keys.filter(word => body.toLowerCase().includes(word)).length
    const explains = hits >= Math.min(3, keys.length) && !PROMISE_RE.test(body)
    const promiseOnly = PROMISE_RE.test(body) && hits < Math.min(3, keys.length)
    if (explains && !promiseOnly) return true
  }
  return false
}

export function findUnansweredOwnerQuestion(
  card: OwnerNoteCardInput,
  comments: RawWorkComment[],
): { exact_words: string; stands_in: string } | null {
  const questions = extractOwnerQuestions(card, comments, card.ownerName)
  for (const question of questions) {
    const later = comments.slice(question.index + 1)
    if (!laterCommentAnswers(question.exact_words, later)) {
      return { exact_words: question.exact_words, stands_in: question.stands_in }
    }
  }
  return null
}

function numbersIn(text: string): string[] {
  return [...text.matchAll(NUMBER_RE)].map(match => match[0]!)
}

export function ownerNoteCheckErrors(
  note: Pick<OwnerNote, 'wanted' | 'works' | 'missing' | 'question' | 'unanswered_owner_question' | 'odd_numbers'>,
  card: OwnerNoteCardInput,
  judgment: OwnerNoteJudgmentInput,
): string[] {
  const errors: string[] = []
  const facing = ownerFacingNoteText({
    ...note,
    agent_notes: '',
    ask_in_one_sentence: 'x',
    reader_failed: false,
    comments_cut: 0,
  })
  const words = countWords(facing)
  if (words > MAX_OWNER_NOTE_WORDS) errors.push(`owner note has ${words} words; at most ${MAX_OWNER_NOTE_WORDS}`)
  const marks = facing.match(/\?/g)?.length ?? 0
  if (marks > 1) errors.push('owner note has more than one question mark')
  if (FORBIDDEN_WORD_RE.test(facing) || AC_ID_RE.test(facing) || COMMENT_NUMBER_RE.test(facing)
    || COMMIT_HASH_RE.test(facing) || FILE_PATH_RE.test(facing)) {
    errors.push('owner note uses a forbidden word, id, hash, path, or comment number')
  }
  const allowed = `${cardCorpus(card)}\n${judgmentCorpus(judgment)}`
  for (const number of numbersIn(facing)) {
    if (!allowed.includes(number)) errors.push(`number ${number} is not in the card or the judgment`)
  }
  if (note.unanswered_owner_question) {
    const wordsExact = note.unanswered_owner_question.exact_words
    if (!card.cardText.includes(wordsExact) && !normalizeSpace(card.cardText).includes(normalizeSpace(wordsExact))) {
      errors.push('unanswered owner question exact words are not in the card text')
    }
  }
  if (note.odd_numbers) {
    for (const number of numbersIn(note.odd_numbers.numbers_quoted)) {
      if (!card.cardText.includes(number) && !judgmentCorpus(judgment).includes(number)) {
        errors.push(`odd number ${number} is not in the card or the judgment`)
      }
    }
  }
  return errors
}

function sanitizeDraft(
  draft: OwnerNoteDraft,
  card: OwnerNoteCardInput,
  comments: RawWorkComment[],
): OwnerNoteDraft {
  const unanswered = draft.unanswered_owner_question
  const verifiedUnanswered = unanswered
    && (card.cardText.includes(unanswered.exact_words) || normalizeSpace(card.cardText).includes(normalizeSpace(unanswered.exact_words)))
    ? unanswered
    : findUnansweredOwnerQuestion(card, comments)
  const codeUnanswered = findUnansweredOwnerQuestion(card, comments)
  return {
    ...draft,
    unanswered_owner_question: verifiedUnanswered ?? codeUnanswered,
    question: (verifiedUnanswered ?? codeUnanswered)?.exact_words
      ? ((verifiedUnanswered ?? codeUnanswered)!.exact_words.endsWith('?')
        ? (verifiedUnanswered ?? codeUnanswered)!.exact_words
        : `${(verifiedUnanswered ?? codeUnanswered)!.exact_words}?`)
      : draft.question,
  }
}

export function applyOwnerNoteAction(
  verdict: InspectorVerdict,
  note: OwnerNote,
): InspectorVerdict {
  const sendBack = Boolean(note.unanswered_owner_question || note.odd_numbers)
  if (!sendBack) return { ...verdict, owner_note: note }
  if (verdict.recommendation.action !== 'accept' && verdict.recommendation.action !== 'needs_owner') {
    return { ...verdict, owner_note: note }
  }
  const teamQuestion = note.question
    ?? note.unanswered_owner_question?.exact_words
    ?? note.odd_numbers?.question_to_the_team
    ?? 'Why do these numbers not fit?'
  return {
    ...verdict,
    owner_note: note,
    recommendation: {
      ...verdict.recommendation,
      action: 'return',
      destination: 'Queued',
      eligible: false,
      remaining_question: teamQuestion,
      intent: ownerFacingNoteText(note).slice(0, 1000) || verdict.recommendation.intent,
    },
    proposed_verb: 'Reject Review',
    proposed_next_status: 'Queued',
    open_question: teamQuestion,
    exception_record: {
      ...verdict.exception_record,
      needed: true,
      key_question: teamQuestion,
      proposed_next_action: 'Reject Review',
    },
  }
}

function ensureSentBack(note: OwnerNote, sendBack: boolean): OwnerNote {
  if (!sendBack) return note
  const facing = ownerFacingNoteText(note)
  if (/\bsent back\b/i.test(facing)) return note
  const missing = `${note.missing.replace(/\s+$/g, '')} Sent back for that.`
  return { ...note, missing }
}

export function buildOwnerNotePrompt(
  card: OwnerNoteCardInput,
  judgment: OwnerNoteJudgmentInput,
  feedback?: string,
): string {
  return [
    'Write a short note for a busy reader who has not seen the card.',
    'First say what was wanted, then what works now, then what does not, then ONE question or null.',
    'At most about 90 words together. Short sentences. Everyday words. Numbers with their meaning.',
    'Do not use packet, criterion, revision, scope, disposition, verdict, tool names, file paths, commit hashes, or comment numbers.',
    'Put advice to agents in agent_notes. The owner never sees that field.',
    'Look first for questions the owner asked on the card or earlier comments. A quote of the owner inside a worker comment counts. A promise is not an answer.',
    'If a result looks odd against the card\'s own numbers, ask the team why.',
    'Also return ask_in_one_sentence: what is asked of whom, or nothing.',
    'Output valid JSON matching the schema only.',
    feedback ? `Rewrite using this reader feedback: ${feedback}` : '',
    wrapUntrustedCardData('card', {
      title: card.title,
      description: card.description,
      comments: card.comments,
      comments_cut: card.commentsCut,
      comments_cut_notice: card.commentsCut
        ? `${card.commentsCut} comment(s) were cut because they were long; none were dropped.`
        : 'No comments were cut.',
      contract_or_decision_questions: card.contractOrDecisionQuestions,
    }, 'owner-note'),
    wrapUntrustedCardData('judgment', judgment, 'owner-note'),
  ].filter(Boolean).join('\n')
}

export function buildOwnerNoteReaderPrompt(noteText: string, askInOneSentence: string): string {
  return [
    'You are a fresh reader. You see only the note below, not the card.',
    'Say in one sentence what is asked of whom, or "nothing".',
    'Then say whether that sentence means the same as the supplied ask.',
    'Output valid JSON matching the schema only.',
    wrapUntrustedCardData('note', noteText, 'owner-note-reader'),
    wrapUntrustedCardData('ask_in_one_sentence', askInOneSentence, 'owner-note-reader'),
  ].join('\n')
}

function parseUsageFromCodexJson(stdout: string): OwnerNoteUsage | undefined {
  let input = 0
  let output = 0
  let found = false
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line) as {
        usage?: { input_tokens?: number; output_tokens?: number }
        msg?: { usage?: { input_tokens?: number; output_tokens?: number } }
      }
      const usage = event.usage ?? event.msg?.usage
      if (usage && (usage.input_tokens || usage.output_tokens)) {
        input += usage.input_tokens ?? 0
        output += usage.output_tokens ?? 0
        found = true
      }
    } catch {
      // Non-JSON lines are ignored; schema output still comes from the -o file.
    }
  }
  return found ? { input_tokens: input, output_tokens: output } : undefined
}

async function invokeReadOnlyOwnerNoteModel(request: OwnerNoteModelRequest): Promise<{ raw: unknown; usage?: OwnerNoteUsage }> {
  const sandboxCheck = inspectReviewerSandboxConfig({
    model: request.model,
    sandbox: 'read-only',
    tools: [],
    env: request.env,
  })
  if (!sandboxCheck.safe) {
    throw new ReviewerSecurityError(sandboxCheck.violations.join('; '))
  }
  const dir = mkdtempSync(join(tmpdir(), 'tinstar-inspector-note-'))
  const schemaPath = join(dir, 'schema.json')
  const outputPath = join(dir, 'note.json')
  try {
    writeFileSync(schemaPath, JSON.stringify(request.schema, null, 2), 'utf8')
    const baseArgs = buildCodexExecArgs({ model: request.model, schemaPath, outputPath })
    const stdinMarker = baseArgs.pop()
    const codexArgs = [
      ...baseArgs,
      '-c', `model_reasoning_effort="${OWNER_NOTE_EFFORT}"`,
      '--json',
      stdinMarker ?? '-',
    ]
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('codex', codexArgs, {
        env: request.env,
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        reject(new Error(`codex exec timed out after ${request.timeoutMs}ms`))
      }, request.timeoutMs)
      child.stdout.on('data', chunk => { out += String(chunk) })
      child.stderr.on('data', chunk => { err += String(chunk) })
      child.on('error', e => { clearTimeout(timer); reject(e) })
      child.on('close', exitCode => { clearTimeout(timer); resolve({ code: exitCode, stdout: out, stderr: err }) })
      child.stdin.write(request.prompt)
      child.stdin.end()
    })
    if (code !== 0) {
      const combined = `${stderr}\n${stdout}`
      if (isQuotaRefusalText(combined)) {
        throw new QuotaRefusalError(`Headless reviewer stopped on quota/rate-limit refusal: ${combined.slice(-600)}`)
      }
      throw new Error(`codex exec exited with ${code}: ${combined.slice(-600)}`)
    }
    const raw = readFileSync(outputPath, 'utf8').trim() || stdout.trim()
    return { raw: JSON.parse(raw), usage: parseUsageFromCodexJson(stdout) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export const spawnOwnerNoteModel: OwnerNoteInvoker = async request => {
  const result = await invokeReadOnlyOwnerNoteModel(request)
  return { draft: ownerNoteDraftSchema.parse(result.raw), usage: result.usage }
}

export const spawnOwnerNoteReader: OwnerNoteReaderInvoker = async request => {
  const result = await invokeReadOnlyOwnerNoteModel(request)
  return { draft: ownerNoteReaderSchema.parse(result.raw), usage: result.usage }
}

function usageTokens(usage?: OwnerNoteUsage): number {
  return (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0)
}

function draftToNote(draft: OwnerNoteDraft, commentsCut: number, readerFailed: boolean): OwnerNote {
  return ownerNoteSchema.parse({
    wanted: draft.wanted.trim(),
    works: draft.works.trim(),
    missing: draft.missing.trim(),
    question: draft.question?.trim() || null,
    agent_notes: draft.agent_notes ?? '',
    unanswered_owner_question: draft.unanswered_owner_question,
    odd_numbers: draft.odd_numbers,
    ask_in_one_sentence: draft.ask_in_one_sentence.trim() || 'nothing',
    reader_failed: readerFailed,
    comments_cut: commentsCut,
  })
}

export async function writeOwnerNote(
  verdict: InspectorVerdict,
  record: RawWorkCardRecord,
  options: WriteOwnerNoteOptions = {},
): Promise<WriteOwnerNoteResult> {
  const started = performance.now()
  const model = options.model ?? DEFAULT_REVIEWER_MODEL
  const env = buildSanitizedReviewerEnv(options.env ?? process.env)
  const timeoutMs = options.timeoutMs ?? DEFAULT_REVIEWER_TIMEOUT_MS
  const card = buildOwnerNoteCardInput(record, {
    contractText: record.implementation_contract?.chunks?.map(chunk => chunk.text).join('\n') ?? null,
  })
  const comments = normalizeCommentsChronological(record.comments)
  const judgment = judgmentInputFromVerdict(verdict)
  const invokeNote = options.invokeNote ?? spawnOwnerNoteModel
  const invokeReader = options.invokeReader ?? spawnOwnerNoteReader
  const noteSchema = zodToJsonSchema(ownerNoteDraftSchema, { $refStrategy: 'none' }) as Record<string, unknown>
  const readerSchema = zodToJsonSchema(ownerNoteReaderSchema, { $refStrategy: 'none' }) as Record<string, unknown>
  let calls = 0
  let tokens = 0

  const runNote = async (feedback?: string) => {
    calls++
    const result = await invokeNote({
      model,
      prompt: buildOwnerNotePrompt(card, judgment, feedback),
      schema: noteSchema,
      env,
      timeoutMs,
    })
    tokens += usageTokens(result.usage)
    return sanitizeDraft(ownerNoteDraftSchema.parse(result.draft), card, comments)
  }

  const runReader = async (note: OwnerNote) => {
    calls++
    const result = await invokeReader({
      model,
      prompt: buildOwnerNoteReaderPrompt(ownerFacingNoteText(note), note.ask_in_one_sentence),
      schema: readerSchema,
      env,
      timeoutMs,
    })
    tokens += usageTokens(result.usage)
    return ownerNoteReaderSchema.parse(result.draft)
  }

  let draft = await runNote()
  let note = draftToNote(draft, card.commentsCut, false)
  let reader = await runReader(note)
  const asked = reader.asked.trim().toLowerCase()
  const readerClear = asked === 'nothing' || asked.split(/\s+/).length >= 3
  if (!reader.same_meaning || !readerClear) {
    draft = await runNote(reader.asked)
    note = draftToNote(draft, card.commentsCut, false)
    reader = await runReader(note)
    if (!reader.same_meaning) {
      note = { ...note, reader_failed: true }
    }
  }

  const sendBack = Boolean(note.unanswered_owner_question || note.odd_numbers)
  note = ensureSentBack(note, sendBack && (verdict.recommendation.action === 'accept' || verdict.recommendation.action === 'needs_owner'))
  let errors = ownerNoteCheckErrors(note, card, judgment)
  if (errors.length > 0) {
    draft = await runNote(errors.join('; '))
    note = draftToNote(draft, card.commentsCut, note.reader_failed)
    note = ensureSentBack(note, Boolean(note.unanswered_owner_question || note.odd_numbers)
      && (verdict.recommendation.action === 'accept' || verdict.recommendation.action === 'needs_owner'))
    errors = ownerNoteCheckErrors(note, card, judgment)
    if (errors.length > 0) {
      throw new Error(`Owner note failed checks: ${errors.join('; ')}`)
    }
  }

  const updated = applyOwnerNoteAction(verdict, note)
  if (updated.recommendation.action === 'accept' && verdict.recommendation.action !== 'accept') {
    throw new Error('Owner note must never turn a result into accept')
  }
  return {
    note,
    verdict: updated,
    calls,
    seconds: Math.round((performance.now() - started) / 10) / 100,
    tokens,
  }
}

function loadJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown
}

function asCardRecord(raw: unknown): RawWorkCardRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as RawWorkCardRecord
  if (!record.card || typeof record.card !== 'object') return null
  return record
}

function packetAsRecord(packet: ReviewPacket): RawWorkCardRecord {
  return {
    card: {
      id: packet.card_key,
      key: packet.card_key,
      name: packet.card_title,
      description: packet.plan.map(item => item.outcome.expect).join(' '),
    },
    comments: [],
  }
}

export function loadOwnerNoteQueue(queuePath: string): Map<string, RawWorkCardRecord> {
  const map = new Map<string, RawWorkCardRecord>()
  const add = (record: RawWorkCardRecord) => {
    map.set(inferCardKey(record), record)
  }
  const stats = statSync(queuePath)
  if (stats.isDirectory()) {
    const cardsDir = existsSync(join(queuePath, 'cards')) ? join(queuePath, 'cards') : queuePath
    for (const name of readdirSync(cardsDir).filter(file => file.endsWith('.json')).sort()) {
      const raw = loadJsonFile(join(cardsDir, name))
      const record = asCardRecord(raw)
      if (record) {
        add(record)
        continue
      }
      const packet = reviewPacketSchema.safeParse(raw)
      if (packet.success) add(packetAsRecord(packet.data))
    }
    return map
  }

  const text = readFileSync(queuePath, 'utf8')
  if (queuePath.endsWith('.jsonl')) {
    for (const line of text.split('\n').filter(Boolean)) {
      const raw = JSON.parse(line) as unknown
      const record = asCardRecord(raw)
      if (record) add(record)
    }
    return map
  }

  const parsed = JSON.parse(text) as unknown
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cards?: unknown }).cards)
      ? (parsed as { cards: unknown[] }).cards
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { records?: unknown }).records)
        ? (parsed as { records: unknown[] }).records
        : [parsed]
  for (const item of list) {
    const record = asCardRecord(item)
    if (record) add(record)
    else if (typeof item === 'string' && item.trim()) {
      const sibling = join(dirname(queuePath), 'cards', `${item.trim()}.json`)
      if (existsSync(sibling)) {
        const loaded = asCardRecord(loadJsonFile(sibling))
        if (loaded) add(loaded)
      }
    }
  }
  return map
}

function parseCardKeys(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map(item => item.trim()).filter(Boolean)
}

export async function runOwnerNoteCli(
  args: string[],
  stdout: (text: string) => void = text => process.stdout.write(text),
  options: WriteOwnerNoteOptions = {},
): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      log: { type: 'string' },
      queue: { type: 'string' },
      cards: { type: 'string' },
      out: { type: 'string' },
      model: { type: 'string', default: DEFAULT_REVIEWER_MODEL },
      'timeout-ms': { type: 'string', default: String(DEFAULT_REVIEWER_TIMEOUT_MS) },
      help: { type: 'boolean', default: false },
    },
  })
  if (values.help) {
    stdout('Usage: inspector note --log <results.jsonl> --queue <mate-list or packets> --cards <keys> --out <file>\n')
    return
  }
  if (!values.log || !values.queue || !values.cards || !values.out) {
    throw new Error('--log, --queue, --cards and --out are required')
  }
  const keys = parseCardKeys(values.cards)
  const queue = loadOwnerNoteQueue(values.queue)
  const logged = await readLoggedRecommendations(values.log)
  const byKey = new Map(logged.map(entry => [entry.card_key, entry]))
  const timeoutMs = Number(values['timeout-ms'])
  const written: LoggedRecommendationEntry[] = []

  for (const key of keys) {
    const entry = byKey.get(key)
    const record = queue.get(key)
    if (!entry) throw new Error(`No saved result for ${key}`)
    if (!record) throw new Error(`No queue card for ${key}`)
    const result = await writeOwnerNote(entry.verdict, record, {
      ...options,
      model: values.model,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REVIEWER_TIMEOUT_MS,
    })
    stdout(`${key} calls=${result.calls} seconds=${result.seconds} tokens=${result.tokens}\n`)
    written.push({
      ...entry,
      proposed_verb: result.verdict.proposed_verb,
      proposed_next_status: result.verdict.proposed_next_status,
      batch_eligible: result.verdict.recommendation.eligible,
      verdict: result.verdict,
    })
  }

  await mkdir(dirname(values.out), { recursive: true })
  await writeFile(values.out, written.map(entry => JSON.stringify(entry)).join('\n') + '\n', 'utf8')
}
