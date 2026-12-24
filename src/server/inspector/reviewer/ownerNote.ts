import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { reviewPacketSchema, type ReviewPacket } from '../../../shared/reviewPacket'
import { wrapUntrustedCardData } from './criteria'
import {
  classifyOwnerSource,
  inferCardKey,
  normalizeCommentsChronological,
  reconstructReviewEpisodes,
  sanitizeRecorderName,
} from './history'
import { buildPacketFromEpisode } from './replay'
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

export const MAX_OWNER_NOTE_WORDS = 40
export const MAX_MORE_WORDS = 120
export const MAX_COMMENT_CHARS = 1800
export const OWNER_NOTE_EFFORT = 'low'
export const ACCEPT_THIS_QUESTION = 'Accept this?'
const ORDER_START_RE = /^(?:Open|Verify|Get|Check|Collect|Provide)\b/

const FORBIDDEN_WORD_RE =
  /\b(?:packet|criterion|criteria|revision|scope|disposition|verdict|OMITTED|no-criteria)\b/i
const AC_ID_RE = /\bAC-\d+\b/i
const COMMIT_HASH_RE = /\b[0-9a-f]{7,40}\b/i
const FILE_PATH_RE = /(?:^|[\s"'`(])(?:\.{0,2}\/|~\/|[A-Za-z]:\\)[^\s"'`)]+|\/(?:[\w.-]+\/)+[\w.-]+|\b[\w.-]+\.(?:ts|tsx|js|mjs|cjs|json|md|yml|yaml)\b/
const COMMENT_NUMBER_RE = /\bcomments?\s*(?:id\s*)?#?\d+\b/i
const NUMBER_RE = /\d+(?:\.\d+)?/g

export const ownerNoteDraftSchema = z.object({
  asked_for: z.string(),
  got: z.string(),
  not_perfect: z.string().nullable(),
  question: z.string().nullable(),
  more: z.string().nullable(),
  blocker: z.string().nullable(),
  owner_decision: z.object({
    question: z.string(),
    on_yes: z.string(),
    on_no: z.string(),
    recommendation: z.string(),
  }).nullable(),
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
  team_question: z.string().nullable(),
  ask_in_one_sentence: z.string(),
}).strict()
export type OwnerNoteDraft = z.infer<typeof ownerNoteDraftSchema>

export const ownerNoteReaderSchema = z.object({
  asked_for: z.string(),
  asked_of_owner: z.string(),
  on_yes: z.string(),
  owner_is_asked: z.boolean(),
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
  note: OwnerNote | null
  verdict: InspectorVerdict
  calls: number
  seconds: number
  tokens: number
}

export function ownerFacingNoteText(note: OwnerNote): string {
  return [
    note.asked_for ? `You asked for: ${note.asked_for}` : '',
    note.got ? `You got: ${note.got}` : '',
    note.not_perfect ? `Not perfect: ${note.not_perfect}` : '',
    note.question,
  ]
    .map(part => (part ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
}

export function ownerMainText(note: Pick<OwnerNote, 'asked_for' | 'got' | 'not_perfect' | 'question'>): string {
  return [note.asked_for, note.got, note.not_perfect, note.question]
    .map(part => (part ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
}

export function visibleOwnerFacingNoteText(
  source: { owner_note?: OwnerNote | null; owner_note_reader_failed?: boolean },
): string | null {
  if (source.owner_note && !source.owner_note.reader_failed && !source.owner_note_reader_failed) {
    const text = ownerFacingNoteText(source.owner_note)
    return text || null
  }
  return null
}

export function ownerFacingRecommendationText(verdict: InspectorVerdict): string {
  return visibleOwnerFacingNoteText(verdict) ?? verdict.short_reason
}

function countWords(text: string): number {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed.split(' ').length : 0
}

function foldSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function exactWordsStandInCard(exactWords: string, cardText: string): boolean {
  return foldSpace(cardText).includes(foldSpace(exactWords))
}

export function commentAuthorLabel(comment: RawWorkComment): string {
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
  return {
    cardKey: inferCardKey(record),
    title,
    description,
    comments,
    commentsCut,
    contractOrDecisionQuestions: questions,
    cardText: [title, description, ...ordered.map(comment => comment.body ?? ''), ...questions].join('\n'),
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

function numbersIn(text: string): string[] {
  return [...text.matchAll(NUMBER_RE)].map(match => match[0]!)
}

function numberTokens(text: string): Set<string> {
  return new Set(numbersIn(text))
}

const ISSUE_STOP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'still', 'have', 'been', 'were', 'they', 'them',
  'then', 'than', 'when', 'what', 'which', 'into', 'over', 'need', 'needs',
])

function issueTokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(token => token.length >= 4 && !ISSUE_STOP_WORDS.has(token))
    .map(token => token.endsWith('s') && token.length > 4 ? token.slice(0, -1) : token)
}

export function outstandingIssueTexts(judgment: OwnerNoteJudgmentInput): string[] {
  const texts: string[] = []
  if (judgment.action !== 'accept') {
    if (judgment.short_reason.trim()) texts.push(judgment.short_reason)
    if (judgment.open_question?.trim()) texts.push(judgment.open_question)
  }
  for (const finding of judgment.findings) {
    if (finding.remaining_gap?.trim()) texts.push(finding.remaining_gap)
    else if (
      finding.state !== 'pass' && finding.state !== 'waived' && finding.state !== 'substitute' && finding.state !== 'context'
      && finding.note.trim()
    ) {
      texts.push(finding.note)
    }
  }
  return texts
}

function noteNamesOutstandingIssue(notPerfect: string, judgment: OwnerNoteJudgmentInput): boolean {
  const noteTokens = new Set(issueTokens(notPerfect))
  const issues = outstandingIssueTexts(judgment)
  if (issues.length === 0) return Boolean(notPerfect.trim())
  return issues.some(issue => issueTokens(issue).some(token => noteTokens.has(token)))
}

export function validOwnerDecision(decision: OwnerNote['owner_decision']): boolean {
  if (!decision) return false
  const fields = [decision.question, decision.on_yes, decision.on_no, decision.recommendation]
  if (fields.some(field => !field.trim())) return false
  if ((decision.question.match(/\?/g) ?? []).length !== 1) return false
  if (ORDER_START_RE.test(decision.question.trim())) return false
  return true
}

function cardNamesBlocker(card: OwnerNoteCardInput, judgment: OwnerNoteJudgmentInput): boolean {
  return /\bblocker\b/i.test(`${card.cardText}\n${judgmentCorpus(judgment)}`)
}

export function judgmentHasUnresolvedGap(judgment: OwnerNoteJudgmentInput): boolean {
  if (judgment.action !== 'accept') return true
  return judgment.findings.some(finding =>
    Boolean(finding.remaining_gap?.trim())
    || (finding.state !== 'pass' && finding.state !== 'waived' && finding.state !== 'substitute' && finding.state !== 'context'),
  )
}

const VAGUE_NOT_PERFECT_RE =
  /^(?:some|several|a few|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:checks?|tests?|items?)\s+still\s+need(?:s)?\s+proof\.?$/i

export function vagueNotPerfect(text: string): boolean {
  return VAGUE_NOT_PERFECT_RE.test(text.replace(/\s+/g, ' ').trim())
}

export function ownerNoteCheckErrors(
  note: Pick<OwnerNote, 'asked_for' | 'got' | 'not_perfect' | 'question' | 'more' | 'blocker' | 'owner_decision' | 'unanswered_owner_question' | 'odd_numbers' | 'team_question'>,
  card: OwnerNoteCardInput,
  judgment: OwnerNoteJudgmentInput,
): string[] {
  const errors: string[] = []
  const facing = [
    ownerFacingNoteText({
      ...note,
      not_perfect: note.not_perfect ?? null,
      more: note.more ?? null,
      blocker: note.blocker ?? null,
      owner_decision: note.owner_decision ?? null,
      agent_notes: '',
      team_question: note.team_question ?? null,
      ask_in_one_sentence: 'x',
      reader_failed: false,
      reader_answer: null,
      comments_cut: 0,
    }),
    note.more ?? '',
  ].join(' ')
  const mainWords = countWords(ownerMainText(note))
  if (mainWords > MAX_OWNER_NOTE_WORDS) errors.push(`owner note has ${mainWords} words; at most ${MAX_OWNER_NOTE_WORDS}`)
  if (note.more && countWords(note.more) > MAX_MORE_WORDS) {
    errors.push(`more has more than ${MAX_MORE_WORDS} words`)
  }
  const marks = ownerMainText(note).match(/\?/g)?.length ?? 0
  if (marks > 1) errors.push('owner note has more than one question mark')
  if (FORBIDDEN_WORD_RE.test(facing) || AC_ID_RE.test(facing) || COMMENT_NUMBER_RE.test(facing)
    || COMMIT_HASH_RE.test(facing) || FILE_PATH_RE.test(facing)) {
    errors.push('owner note uses a forbidden word, id, hash, path, or comment number')
  }
  const allowedNumbers = numberTokens(`${card.cardText}\n${judgmentCorpus(judgment)}`)
  for (const number of numbersIn(facing)) {
    if (!allowedNumbers.has(number)) errors.push(`number ${number} is not in the card or the judgment`)
  }
  if (note.unanswered_owner_question && !exactWordsStandInCard(note.unanswered_owner_question.exact_words, card.cardText)) {
    errors.push('unanswered owner question exact words are not in the card text')
  }
  if (note.odd_numbers) {
    for (const number of numbersIn(note.odd_numbers.numbers_quoted)) {
      if (!allowedNumbers.has(number)) {
        errors.push(`odd number ${number} is not in the card or the judgment`)
      }
    }
  }
  if (cardNamesBlocker(card, judgment) && !/\bblocker\b/i.test(`${note.more ?? ''} ${note.blocker ?? ''}`)) {
    errors.push('the card or judgment names a blocker, so more must say what it is')
  }
  if (note.not_perfect && vagueNotPerfect(note.not_perfect)) {
    errors.push('not_perfect must name the concrete thing, not only that checks still need proof')
  }
  if (judgmentHasUnresolvedGap(judgment) && !note.not_perfect?.trim()) {
    errors.push('a judgment with an unresolved gap must name that gap in not_perfect')
  }
  if (judgmentHasUnresolvedGap(judgment) && note.not_perfect?.trim()
    && !noteNamesOutstandingIssue(note.not_perfect, judgment)) {
    errors.push('not_perfect must name the actual outstanding issue from the judgment')
  }
  const sendBack = Boolean(note.unanswered_owner_question || note.odd_numbers || note.team_question)
  if (sendBack && note.question) {
    errors.push('a card sent back to the team must not put a question in the owner text')
  }
  if (!sendBack && judgment.action === 'accept' && !validOwnerDecision(note.owner_decision)
    && note.question !== ACCEPT_THIS_QUESTION) {
    errors.push('a finished proven card asks exactly Accept this?')
  }
  if (validOwnerDecision(note.owner_decision) && note.question !== note.owner_decision!.question) {
    errors.push('a real owner choice uses the decision question')
  }
  return errors
}

function dropUnverifiedOwnerQuestion(draft: OwnerNoteDraft, card: OwnerNoteCardInput): {
  draft: OwnerNoteDraft
  dropped: boolean
} {
  const unanswered = draft.unanswered_owner_question
  if (!unanswered) return { draft, dropped: false }
  if (exactWordsStandInCard(unanswered.exact_words, card.cardText)) return { draft, dropped: false }
  return {
    draft: { ...draft, unanswered_owner_question: null },
    dropped: true,
  }
}

function shapeSendBack(draft: OwnerNoteDraft, judgment: OwnerNoteJudgmentInput): OwnerNoteDraft {
  const decision = draft.owner_decision && validOwnerDecision({
    question: draft.owner_decision.question.trim(),
    on_yes: draft.owner_decision.on_yes.trim(),
    on_no: draft.owner_decision.on_no.trim(),
    recommendation: draft.owner_decision.recommendation.trim(),
  }) ? {
    question: draft.owner_decision.question.trim(),
    on_yes: draft.owner_decision.on_yes.trim(),
    on_no: draft.owner_decision.on_no.trim(),
    recommendation: draft.owner_decision.recommendation.trim(),
  } : null
  const sendBack = Boolean(draft.unanswered_owner_question || draft.odd_numbers || judgment.action === 'return')
  if (decision && !sendBack) {
    return {
      ...draft,
      owner_decision: decision,
      question: decision.question,
      team_question: null,
      not_perfect: draft.not_perfect?.trim() || null,
      more: draft.more?.trim() || null,
      blocker: draft.blocker?.trim() || null,
    }
  }
  if (!sendBack && judgment.action === 'accept') {
    return {
      ...draft,
      owner_decision: null,
      question: ACCEPT_THIS_QUESTION,
      team_question: null,
      not_perfect: draft.not_perfect?.trim() || null,
      more: draft.more?.trim() || null,
      blocker: draft.blocker?.trim() || null,
    }
  }
  if (!sendBack) {
    return {
      ...draft,
      owner_decision: null,
      question: draft.question?.trim() || null,
      team_question: draft.team_question?.trim() || null,
      not_perfect: draft.not_perfect?.trim() || null,
      more: draft.more?.trim() || null,
      blocker: draft.blocker?.trim() || null,
    }
  }
  const teamQuestion = draft.team_question?.trim()
    || draft.unanswered_owner_question?.exact_words
    || draft.odd_numbers?.question_to_the_team
    || (judgment.action === 'return' ? judgment.next_step : null)
  return {
    ...draft,
    owner_decision: null,
    question: null,
    team_question: teamQuestion,
    not_perfect: draft.not_perfect?.trim() || null,
    more: draft.more?.trim() || null,
    blocker: draft.blocker?.trim() || null,
  }
}

function preservesJudgedHold(verdict: InspectorVerdict): boolean {
  return Boolean(
    verdict.prompt_injection_detected
    || verdict.recommendation.action === 'needs_owner'
    || verdict.proposed_verb === 'Hold / Needs Owner',
  )
}

export function applyOwnerNoteAction(
  verdict: InspectorVerdict,
  note: OwnerNote,
): InspectorVerdict {
  if (note.reader_failed) {
    return { ...verdict, owner_note: note, owner_note_reader_failed: true }
  }
  const withNote = { ...verdict, owner_note: note, owner_note_reader_failed: false }
  if (preservesJudgedHold(verdict)) return withNote
  const sendBack = Boolean(note.unanswered_owner_question || note.odd_numbers)
  if (!sendBack && validOwnerDecision(note.owner_decision)) {
    if (verdict.recommendation.action === 'accept') {
      return {
        ...withNote,
        recommendation: {
          ...verdict.recommendation,
          eligible: false,
          remaining_question: note.owner_decision!.question,
        },
        open_question: note.owner_decision!.question,
      }
    }
    return withNote
  }
  if (!sendBack && verdict.recommendation.action === 'accept' && note.question === ACCEPT_THIS_QUESTION) {
    return {
      ...withNote,
      recommendation: {
        ...verdict.recommendation,
        remaining_question: ACCEPT_THIS_QUESTION,
      },
      open_question: ACCEPT_THIS_QUESTION,
    }
  }
  if (verdict.recommendation.action === 'return') return withNote
  if (!sendBack) return withNote
  const teamQuestion = note.team_question
    ?? note.unanswered_owner_question?.exact_words
    ?? note.odd_numbers?.question_to_the_team
  if (!teamQuestion) return withNote
  return {
    ...withNote,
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
    exact_consequence: `Dry-run: ${verdict.card_key} returns to Queued: ${teamQuestion}`.slice(0, 1000),
    exception_record: {
      ...verdict.exception_record,
      needed: true,
      key_question: teamQuestion,
      proposed_next_action: 'Reject Review',
    },
  }
}

export function buildOwnerNotePrompt(
  card: OwnerNoteCardInput,
  judgment: OwnerNoteJudgmentInput,
  feedback?: string,
): string {
  return [
    'Write a short note a busy reader can hear after a clip. Use this fixed shape.',
    'asked_for: one spoken sentence of what was asked, in everyday words, not the card title.',
    'got: one or two spoken sentences of what one now sees or can do.',
    'not_perfect: one sentence naming what is still open whenever the judgment has an unresolved gap, missing proof, or is not a finished accept; otherwise null. Name the concrete thing. Never write only "Some checks still need proof" or "Three checks still need proof".',
    'question: for a finished proven card, exactly "Accept this?". For a real choice about options, money, or risk, the owner_decision question. For a card that goes back to the team, null.',
    'more: only for after a tap. What was tested with the numbers, what was not tested, on_yes and on_no, and a blocker. At most 120 words.',
    'All shown fields except more together: at most 40 words. Labels are not counted. Write so asked_for, got, and the question sound natural when spoken.',
    'Wanted tone, invented example: "You asked for: The export should keep the order of the rows. You got: It does, also after you sort the table by hand. Not perfect: Files over 50 MB still take a minute. Accept this?"',
    'owner_decision is set only for a real choice that only the owner can make: options, money, or risk. Fill question, on_yes, on_no, and recommendation. The question is one sentence with one question mark and must not start with Open, Verify, Get, Check, Collect, or Provide.',
    'A finished and proven card needs no special decision. Do not send it back only because there is no choice to make.',
    'A gap that makes the card unfinished sends it back to the team with team_question and no owner question. Missing proof that leaves the asked behaviour unseen, follow-up cards, and checks that put the asked behaviour in doubt are unfinished work, not a decision.',
    'When the asked behaviour is shown by the evidence and only a small, named check is missing, state that missing check in not_perfect and the card may go to the owner. A missing check that puts the asked behaviour itself in doubt still returns the card. Never accept by itself.',
    'If the card or the judgment names an open blocker, put it in more: what it is, whether anybody is hit, and whether approving this card changes it.',
    'Do not use packet, criterion, revision, scope, disposition, verdict, tool names, file paths, commit hashes, or comment numbers.',
    'Put advice to agents in agent_notes. The owner never sees that field.',
    'Look first for questions the owner asked. A quote of the owner inside a worker comment counts. A question a worker prepared for the owner is not a question by the owner. You alone decide whether that owner question is still unanswered. A promise is not an answer.',
    'Odd numbers: do the simple sum yourself. Invented example: one run takes 70 seconds, 24 runs should take about half an hour, the card says 3 hours: ask why. Put the sum in why_they_do_not_fit. A later comment that explains the numbers settles it.',
    'Also return ask_in_one_sentence: what is asked of whom, or nothing.',
    'Output valid JSON matching the schema only.',
    feedback ? `Rewrite using this feedback: ${feedback}` : '',
    wrapUntrustedCardData('card', {
      card_key: card.cardKey,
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

export function ownerShownFields(note: OwnerNote): Record<string, unknown> {
  return {
    asked_for: note.asked_for,
    got: note.got,
    not_perfect: note.not_perfect,
    question: note.question,
    more: note.more,
  }
}

export function buildOwnerNoteReaderPrompt(note: OwnerNote | string): string {
  return [
    'You are a fresh reader. You see only the note below, not the card.',
    'Answer what was asked for. Set owner_is_asked true only when the note asks the owner something. If a question exists, say what happens on yes. If nothing is asked of the owner, owner_is_asked is false; a longer sentence is fine.',
    'Output valid JSON matching the schema only.',
    wrapUntrustedCardData('note', typeof note === 'string' ? note : ownerShownFields(note), 'owner-note-reader'),
  ].join('\n')
}

function readerAgrees(note: OwnerNote, reader: OwnerNoteReaderDraft): boolean {
  if (!reader.asked_for.trim()) return false
  if (reader.owner_is_asked !== Boolean(note.question)) return false
  if (note.question && !reader.on_yes.trim()) return false
  return true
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
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('codex', [
        ...baseArgs,
        '-c', `model_reasoning_effort="${OWNER_NOTE_EFFORT}"`,
        '--json',
        stdinMarker ?? '-',
      ], {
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
    asked_for: draft.asked_for.trim(),
    got: draft.got.trim(),
    not_perfect: draft.not_perfect?.trim() || null,
    question: draft.question?.trim() || null,
    more: draft.more?.trim() || null,
    blocker: draft.blocker?.trim() || null,
    owner_decision: draft.owner_decision
      ? {
          question: draft.owner_decision.question.trim(),
          on_yes: draft.owner_decision.on_yes.trim(),
          on_no: draft.owner_decision.on_no.trim(),
          recommendation: draft.owner_decision.recommendation.trim(),
        }
      : null,
    agent_notes: draft.agent_notes ?? '',
    unanswered_owner_question: draft.unanswered_owner_question,
    odd_numbers: draft.odd_numbers,
    team_question: draft.team_question?.trim() || null,
    ask_in_one_sentence: draft.ask_in_one_sentence.trim() || 'nothing',
    reader_failed: readerFailed,
    reader_answer: null,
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
    const parsed = ownerNoteDraftSchema.parse(result.draft)
    const verified = dropUnverifiedOwnerQuestion(parsed, card)
    return { draft: shapeSendBack(verified.draft, judgment), dropped: verified.dropped }
  }

  const runReader = async (note: OwnerNote) => {
    calls++
    const result = await invokeReader({
      model,
      prompt: buildOwnerNoteReaderPrompt(note),
      schema: readerSchema,
      env,
      timeoutMs,
    })
    tokens += usageTokens(result.usage)
    return ownerNoteReaderSchema.parse(result.draft)
  }

  const readUntilClear = async (note: OwnerNote, rewrite: (feedback: string) => Promise<OwnerNote>) => {
    let current = note
    let reader = await runReader(current)
    if (readerAgrees(current, reader)) return { ...current, reader_answer: reader }
    current = await rewrite([reader.asked_for, reader.asked_of_owner, reader.on_yes].filter(Boolean).join(' '))
    reader = await runReader(current)
    if (!readerAgrees(current, reader)) return { ...current, reader_failed: true, reader_answer: reader }
    return { ...current, reader_answer: reader }
  }

  let written = await runNote()
  if (written.dropped) {
    written = await runNote('The unanswered owner question exact words were not in the card text. Quote the owner words from the card, or set unanswered_owner_question to null.')
  }
  let note = draftToNote(written.draft, card.commentsCut, false)
  note = await readUntilClear(note, async feedback => {
    written = await runNote(feedback)
    return draftToNote(written.draft, card.commentsCut, false)
  })

  let errors = ownerNoteCheckErrors(note, card, judgment)
  if (errors.length > 0) {
    written = await runNote(errors.join('; '))
    note = draftToNote(written.draft, card.commentsCut, false)
    note = await readUntilClear(note, async feedback => {
      written = await runNote(feedback)
      return draftToNote(written.draft, card.commentsCut, false)
    })
    errors = ownerNoteCheckErrors(note, card, judgment)
    if (errors.length > 0 && !note.reader_failed) {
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

interface OwnerNoteQueueCard {
  record: RawWorkCardRecord
  reviewCycleId: string | null
  buildRevision: string | null
}

const UNPROVEN_IDENTITY_RE = /^(?:unknown|unidentified|asof-\d{4}-\d{2}-\d{2})$/i

function provenIdentity(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  if (!trimmed || UNPROVEN_IDENTITY_RE.test(trimmed)) return null
  return trimmed
}

function sameExistingFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true
  if (!existsSync(left) || !existsSync(right)) return false
  const leftStat = statSync(left)
  const rightStat = statSync(right)
  return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino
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

function cycleAndBuildFromRecord(record: RawWorkCardRecord): { reviewCycleId: string | null; buildRevision: string | null } | null {
  const episodes = reconstructReviewEpisodes(record, { includeOpenEpisode: true })
  const openEp = episodes.at(-1)
  if (!openEp) return null
  const packet = buildPacketFromEpisode(openEp)
  return {
    reviewCycleId: provenIdentity(packet.review_cycle_id),
    buildRevision: provenIdentity(openEp.asOfInput.buildRevision) ?? provenIdentity(packet.build.revision),
  }
}

export function loadOwnerNoteQueue(queuePath: string): Map<string, OwnerNoteQueueCard> {
  const map = new Map<string, OwnerNoteQueueCard>()
  const add = (record: RawWorkCardRecord, cycle?: { reviewCycleId: string | null; buildRevision: string | null } | null) => {
    const resolved = cycle ?? cycleAndBuildFromRecord(record)
    if (!resolved) return
    map.set(inferCardKey(record), {
      record,
      reviewCycleId: provenIdentity(resolved.reviewCycleId),
      buildRevision: provenIdentity(resolved.buildRevision),
    })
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
      if (packet.success) {
        add(packetAsRecord(packet.data), {
          reviewCycleId: provenIdentity(packet.data.review_cycle_id),
          buildRevision: provenIdentity(packet.data.build.revision),
        })
      }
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
  if (sameExistingFile(values.out, values.log)) {
    throw new Error('--out must not be the same file as --log')
  }
  const keys = parseCardKeys(values.cards)
  const queue = loadOwnerNoteQueue(values.queue)
  const logged = await readLoggedRecommendations(values.log)
  const timeoutMs = Number(values['timeout-ms'])
  await mkdir(dirname(values.out), { recursive: true })
  writeFileSync(values.out, '', 'utf8')

  for (const key of keys) {
    const card = queue.get(key)
    const matches = card?.reviewCycleId && card.buildRevision
      ? logged.filter(item =>
        item.card_key === key
        && item.verdict.card_key === key
        && item.review_cycle_id === card.reviewCycleId
        && item.build_revision === card.buildRevision
        && item.verdict.review_cycle_id === card.reviewCycleId)
      : []
    const entry = matches.length === 1 ? matches[0] : undefined
    let written: LoggedRecommendationEntry
    try {
      if (!card) throw new Error(`No queue card for ${key}`)
      if (!card.reviewCycleId || !card.buildRevision) {
        throw new Error(`Cannot prove review cycle and build for ${key}`)
      }
      if (matches.length > 1) throw new Error(`Ambiguous saved results for ${key} matching this review cycle and build`)
      if (!entry) throw new Error(`No saved result for ${key} matching this review cycle and build`)
      const result = await writeOwnerNote(entry.verdict, card.record, {
        ...options,
        model: values.model,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REVIEWER_TIMEOUT_MS,
      })
      stdout(`${key} calls=${result.calls} seconds=${result.seconds} tokens=${result.tokens}\n`)
      written = {
        ...entry,
        proposed_verb: result.verdict.proposed_verb,
        proposed_next_status: result.verdict.proposed_next_status,
        batch_eligible: result.verdict.recommendation.eligible,
        verdict: result.verdict,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      stdout(`${key} failed: ${message}\n`)
      written = entry ?? {
        logged_at: new Date().toISOString(),
        card_key: key,
        review_cycle_id: 'unknown',
        build_revision: 'unknown',
        proposed_verb: 'Not Reviewed',
        proposed_next_status: 'Ready for Review (Open)',
        batch_eligible: false,
        owner_acted_at: null,
        verdict: {
          schema: 'tinstar.inspector-verdict.v1',
          card_key: key,
          review_cycle_id: 'unknown',
          recommendation: {
            action: 'gathering',
            destination: null,
            eligible: false,
            blockers: [message],
            remaining_question: null,
            intent: message,
            unmet_criterion_ids: [],
          },
          proposed_verb: 'Not Reviewed',
          proposed_next_status: 'Ready for Review (Open)',
          short_reason: message.slice(0, 1000) || 'Owner note failed',
          exact_consequence: 'Owner note was not written.',
          proof_links: [],
          falsifying_tests: [],
          findings: [],
          omitted_criteria_caught: [],
          conflicting_comments: [],
          unavailable_sources: [],
          effort_saved_estimate: '0 min',
          doubt: true,
          open_question: null,
          exception_record: {
            needed: true,
            key_question: null,
            relevant_evidence: [],
            proposed_next_action: null,
          },
          evidence_request_resolution: null,
          playbook_refs_used: [],
          prompt_injection_detected: false,
          logged_at: new Date().toISOString(),
          model: values.model ?? DEFAULT_REVIEWER_MODEL,
          sandbox: 'read-only',
        },
      }
    }
    await appendFile(values.out, JSON.stringify(written) + '\n', 'utf8')
  }
}
