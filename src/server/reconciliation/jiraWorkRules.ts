import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { checkInTime } from '../../shared/checkIn'
import { jiraWorkIdSchema } from '../../shared/workIdentity'
import { jiraCreationProvider } from '../../shared/workflow'
export { jiraWorkIdentity, jiraWorkIdSchema } from '../../shared/workIdentity'

export const ownerCallerActor = 'owner-chatgpt'
export const uiCallerActor = 'Tin Star UI'
export const mcpDefaultActor = 'Tin Star MCP'
export const nonMateActors: readonly string[] = ['Will', 'Owner', mcpDefaultActor, ownerCallerActor, uiCallerActor]
export const ownerOnlyAcceptMessage = 'Only the owner can accept a review.'

export function isOwnerReviewActor(actor: string) {
  return actor === ownerCallerActor
}

export function ownerOnlyAcceptRefusal(operationId: string, cardId?: string) {
  return {
    outcome: 'not-saved' as const,
    code: 'owner-only' as const,
    operation_id: operationId,
    ...(cardId ? { card_id: cardId } : {}),
    message: ownerOnlyAcceptMessage,
  }
}

export const jiraStatuses = ['Backlog', 'To Do', 'Queued', 'In Progress', 'Decision', 'Waiting For', 'Ready for Review', 'Waiting for Prod Release', 'Verify in Prod', 'Done', 'Canceled'] as const
const status = z.enum(jiraStatuses)
export type JiraStatus = z.infer<typeof status>

export const jiraVerbs = ['Prioritize', 'Queue', 'Fast-track', 'Start', 'Submit for Review', 'Accept Review', 'Accept Final', 'Release Ready', 'Deployed', 'Verify Passed', 'Complete Directly', 'Request Decision', 'Block', 'Answer Decision', 'Resolve Wait', 'Dequeue', 'Deprioritize', 'Stop and Requeue', 'Return for Preparation', 'Reject Review', 'Verification Failed', 'Release Rejected', 'Cancel', 'Reopen', 'Park'] as const
type Verb = typeof jiraVerbs[number]
const work: JiraStatus[] = ['To Do', 'Queued', 'In Progress', 'Ready for Review', 'Waiting for Prod Release', 'Verify in Prod']
const active: JiraStatus[] = [...work, 'Decision', 'Waiting For']
const nonterminal: JiraStatus[] = ['Backlog', ...active]
const decisionExits = ['Queued', 'In Progress', 'Ready for Review', 'Waiting for Prod Release'] as const
const waitExits = ['To Do', ...decisionExits, 'Decision'] as const
const dispositionVerbs = ['Park', 'Cancel', 'Stop and Requeue'] as const
const interruptVerbs = ['Answer Decision', 'Resolve Wait'] as const
const recovery = ['To Do', 'Queued'] as const
const recoveryVerbs = ['Reject Review', 'Verification Failed', 'Release Rejected', 'Reopen'] as const

export const jiraTransitions: Record<Verb, [from: JiraStatus[], to: readonly JiraStatus[]]> = {
  Prioritize: [['Backlog'], ['To Do']],
  Queue: [['To Do'], ['Queued']],
  'Fast-track': [['Backlog'], ['Queued']],
  Start: [['Queued'], ['In Progress']],
  'Submit for Review': [['In Progress'], ['Ready for Review']],
  'Accept Review': [['Ready for Review'], ['Waiting for Prod Release']],
  'Accept Final': [['Ready for Review'], ['Done']],
  'Release Ready': [['In Progress'], ['Waiting for Prod Release']],
  Deployed: [['Waiting for Prod Release'], ['Verify in Prod']],
  'Verify Passed': [['Verify in Prod'], ['Done']],
  'Complete Directly': [['In Progress'], ['Done']],
  'Request Decision': [nonterminal.filter(value => value !== 'Decision' && value !== 'Ready for Review'), ['Decision']],
  Block: [nonterminal.filter(value => value !== 'Waiting For'), ['Waiting For']],
  'Answer Decision': [['Decision'], [...decisionExits, 'Verify in Prod']],
  'Resolve Wait': [['Waiting For'], [...waitExits, 'Verify in Prod']],
  Dequeue: [['Queued'], ['To Do']],
  Deprioritize: [['To Do'], ['Backlog']],
  'Stop and Requeue': [['In Progress'], ['Queued']],
  'Return for Preparation': [['Queued', 'In Progress'], ['To Do']],
  'Reject Review': [['Ready for Review'], recovery],
  'Verification Failed': [['Verify in Prod'], recovery],
  'Release Rejected': [['Waiting for Prod Release'], recovery],
  Cancel: [nonterminal, ['Canceled']],
  Reopen: [['Done', 'Canceled'], recovery],
  Park: [active, ['Backlog']],
}

const prose = z.string().trim().min(1)
const multiline = prose.transform(value => value.replace(/\r\n?/g, '\n'))
const verbatimAnswer = z.string().refine(value => value.trim().length > 0, 'Enter an answer')
const singleLine = prose.regex(/^[^\r\n]+$/, 'Use one line')
const nativeId = z.string().regex(/^[1-9]\d*$/)
const jiraKey = z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/)
const decisionId = z.string().regex(/^D[1-9]\d*$/)
const issueType = z.enum(['Task', 'Epic'])
const operation = z.string().min(1).max(128)
const question = z.object({
  id: decisionId,
  question: multiline,
  options: z.array(multiline).optional(),
  recommendation: multiline.optional(),
  answer: verbatimAnswer.optional(),
}).strict()
export type JiraDecision = z.infer<typeof question>
const externalBlocker = z.object({
  type: z.enum(['Actor', 'Event']),
  target: singleLine.regex(/^[^\s]+$/, 'Use a canonical external identifier'),
  unblocks_when: multiline,
}).strict()
export type JiraExternalBlocker = z.infer<typeof externalBlocker>
export const jiraCheckInDateSchema = z.string().date()
const jiraCheckInDateTimeSchema = z.string().datetime({ offset: true }).refine(
  value => Number.isFinite(checkInTime(value)),
  'Invalid ISO 8601 date-time with offset',
)
export const jiraCheckInSchema = z.union([jiraCheckInDateSchema, jiraCheckInDateTimeSchema])
export const jiraWaitSchema = z.object({ blocker: externalBlocker, next_check_in: jiraCheckInSchema }).strict()
export const jiraWaitDateOnlySchema = z.object({ blocker: externalBlocker, next_check_in: jiraCheckInDateSchema }).strict()
export type JiraWait = z.infer<typeof jiraWaitSchema>

export const jiraCreateSchema = z.object({
  provider: jiraCreationProvider.default('jira'), operation_id: operation, name: singleLine.max(255), owner: singleLine.optional(),
  description: multiline.optional(), issue_type: issueType.optional(),
}).strict()
export const jiraEditSchema = z.object({
  kind: z.literal('jira_edit'), card_id: jiraWorkIdSchema, operation_id: operation,
  name: singleLine.max(255).optional(), description: multiline.nullable().optional(), owner: singleLine.nullable().optional(),
  assignee: singleLine.optional(),
  add_questions: z.array(question.omit({ answer: true })).min(1).optional(),
  answers: z.array(z.object({ id: decisionId, answer: multiline }).strict()).min(1).optional(),
  repair_open_marker: decisionId.optional(),
  blocker: externalBlocker.nullable().optional(), next_check_in: jiraWaitSchema.shape.next_check_in.optional(), note: multiline.optional(),
}).strict()
export const jiraEditDateOnlySchema = jiraEditSchema.extend({ next_check_in: jiraCheckInDateSchema.optional() }).strict()
const transitionArguments = z.object({
  card_id: jiraWorkIdSchema, operation_id: operation, verb: z.enum(jiraVerbs),
  reason: multiline.optional(), evidence: multiline.optional(),
})
const revisions = { required_revision: singleLine.optional(), live_revision: singleLine.optional() }
const transitionTail = [
  transitionArguments.extend({ verb: z.literal('Deployed'), ...revisions }).strict(),
  transitionArguments.extend({ verb: z.enum(interruptVerbs), to: z.literal('Verify in Prod'), ...revisions }).strict(),
  transitionArguments.extend({ verb: z.literal('Answer Decision'), to: z.enum(decisionExits) }).strict(),
  transitionArguments.extend({ verb: z.literal('Resolve Wait'), to: z.enum(waitExits) }).strict(),
  transitionArguments.extend({ verb: z.enum(recoveryVerbs), to: z.enum(recovery) }).strict(),
  transitionArguments.extend({ verb: z.enum(dispositionVerbs), disposition: multiline.optional() }).strict(),
  transitionArguments.extend({ verb: z.enum(jiraVerbs).exclude(['Block', 'Deployed', ...interruptVerbs, ...dispositionVerbs, ...recoveryVerbs]) }).strict(
    'Revision arguments are only accepted for Deployed or an interrupt exit into Verify in Prod',
  ),
] as const
export const jiraTransitionSchema = z.union([
  transitionArguments.extend({ verb: z.literal('Block'), ...jiraWaitSchema.shape }).strict(),
  ...transitionTail,
])
export const jiraTransitionDateOnlySchema = z.union([
  transitionArguments.extend({ verb: z.literal('Block'), ...jiraWaitDateOnlySchema.shape }).strict(),
  ...transitionTail,
])
export const jiraLinkSchema = z.object({
  card_id: jiraWorkIdSchema, operation_id: operation, action: z.enum(['add', 'remove']),
  target_key: jiraKey.optional(), type: singleLine.optional(),
  direction: z.enum(['outward', 'inward']).optional(), link_id: nativeId.optional(),
}).strict()

export const nextDecisionSchema = z.object({}).strict()
export const answerDecisionToolSchema = z.object({
  card_id: jiraWorkIdSchema,
  operation_id: operation,
  question_id: decisionId,
  answer: verbatimAnswer,
  chosen_option: multiline.optional(),
}).strict()
export const returnToMateSchema = z.object({
  card_id: jiraWorkIdSchema,
  operation_id: operation,
  reason: singleLine.max(1000),
}).strict()

// Cap decoded attachment bytes to prevent unbounded memory allocation during
// base64 decoding, multipart upload buffering, and MCP JSON body parsing.
export const jiraAttachmentMaxBytes = 10 * 1024 * 1024

const attachmentFilename = singleLine.max(255).refine(
  value => !/[/\\\0]/.test(value) && !/[\x00-\x1f\x7f]/.test(value) && value !== '.' && value !== '..',
  'Use a plain single-line filename without path separators',
).refine(value => !/^tinstar-contract-/i.test(value), 'The tinstar-contract- prefix is reserved for implementation contracts')

export const jiraAttachSchema = z.object({
  card_id: jiraWorkIdSchema,
  operation_id: operation,
  filename: attachmentFilename,
  content: z.string(),
  note: multiline.refine(value => value.length <= 2000, 'Keep note at most 2000 characters').optional(),
}).strict()

export type JiraCreate = z.infer<typeof jiraCreateSchema>
export type JiraEdit = z.infer<typeof jiraEditSchema>
export type JiraTransition = z.infer<typeof jiraTransitionSchema>
export type JiraLink = z.infer<typeof jiraLinkSchema>
export type JiraAttach = z.infer<typeof jiraAttachSchema>
export type AnswerDecisionToolInput = z.infer<typeof answerDecisionToolSchema>
export type ReturnToMateInput = z.infer<typeof returnToMateSchema>
export class JiraWorkInputError extends Error {
  partial?: boolean
}

const answeredState = 'Answered(?:(?:\\s|:|-|,|\\()[^\\]\\n]*)?'
const header = new RegExp(`^(D[1-9]\\d*) \\[(Open|${answeredState})\\]: (.*)$`)
const bracketedHeader = /^(D[1-9]\d*) \[([^\]]*)\]: (.*)$/
const unmarkedHeader = /^(D[1-9]\d*): (.*)$/
const decisionBlockSplit = new RegExp(`\\n(?=D[1-9]\\d* \\[(?:Open|${answeredState})\\]:)`)
const decisionFormatChar = /[\u200B\u200C\u200D\u2060\uFEFF]/.source
const decisionFormatChars = new RegExp(decisionFormatChar, 'g')
const leadingFormatCharsPrefix = new RegExp(`^${decisionFormatChar}*`)
export const leadingDecisionFormatChars = new RegExp(`^${decisionFormatChar}+`, 'gm')
export const decisionHeadingPattern = new RegExp(`^${decisionFormatChar}*(D[1-9]\\d*) \\[(?:Open|${answeredState})\\]: `, 'gm')
const decisionBlankLine = `(?!${decisionFormatChar}* {4})(?:(?!\\n)[\\s${decisionFormatChar.slice(1, -1)}])*`
export const decisionTrailingBlankLines = new RegExp(`(?:\\n${decisionBlankLine})+$`)
export const hasLeadingDecisionFormatChars = (text: string) => text.search(leadingDecisionFormatChars) !== -1

const decisionField = /^(?:  )?(Option|Recommendation|Answer): ([^\n]*)$/

type DecisionHeaderEntry = {
  id: string
  marked: boolean
  state?: string
  lineIndex: number
  lineStart: number
  insertOffset: number
}

function scanDecisionHeaders(text: string): DecisionHeaderEntry[] {
  const entries: DecisionHeaderEntry[] = []
  const lines = text.split('\n')
  let offset = 0
  for (const [lineIndex, rawLine] of lines.entries()) {
    const lineNoCr = rawLine.replace(/\r$/, '')
    const prefixLen = leadingFormatCharsPrefix.exec(lineNoCr)?.[0].length ?? 0
    const stripped = lineNoCr.slice(prefixLen)
    const marked = header.exec(stripped) ?? bracketedHeader.exec(stripped)
    if (marked) {
      entries.push({
        id: marked[1]!,
        marked: true,
        state: marked[2]!,
        lineIndex,
        lineStart: offset,
        insertOffset: offset + prefixLen + marked[1]!.length,
      })
    } else {
      const unmarked = unmarkedHeader.exec(stripped)
      if (unmarked) {
        entries.push({
          id: unmarked[1]!,
          marked: false,
          lineIndex,
          lineStart: offset,
          insertOffset: offset + prefixLen + unmarked[1]!.length,
        })
      }
    }
    offset += rawLine.length + 1
  }
  return entries
}

function decisionEntryHasAnswerLine(lines: readonly string[], startLine: number, endLine: number) {
  for (let index = startLine + 1; index < endLine; index++) {
    const stripped = lines[index]!.replace(/\r$/, '').replace(leadingFormatCharsPrefix, '')
    if (decisionField.exec(stripped)?.[1] === 'Answer') return true
  }
  return false
}

function findSingleMissingOpenMarker(text: string): string | null {
  const headers = scanDecisionHeaders(text)
  const unmarked = headers.filter(entry => !entry.marked)
  if (unmarked.length !== 1) return null
  const candidate = unmarked[0]!
  if (headers.some(entry => entry.marked && entry.id === candidate.id)) return null
  const lines = text.split('\n')
  const candidateIndex = headers.indexOf(candidate)
  const nextLine = candidateIndex + 1 < headers.length ? headers[candidateIndex + 1]!.lineIndex : lines.length
  if (decisionEntryHasAnswerLine(lines, candidate.lineIndex, nextLine)) return null
  const repaired = text.slice(0, candidate.insertOffset) + ' [Open]' + text.slice(candidate.insertOffset)
  try {
    readJiraDecisions(repaired, false)
    return candidate.id
  } catch {
    return null
  }
}

export function normalizedDecisionLines(text: string) {
  const lines = text.split('\n')
  let pending = 0
  let answer = false
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(leadingDecisionFormatChars, '')
    const visible = line.replace(decisionFormatChars, '')
    const continuation = line.startsWith('    ')
    if (!continuation && !visible.trim()) continue
    const field = decisionField.exec(line)
    if (continuation || field) {
      for (let i = pending; i < index; i++) lines[i] = continuation || !answer ? '    ' : ''
    }
    if (!continuation) answer = field?.[1] === 'Answer'
    else if (!visible.trim() && (!answer || /[^ ]/.test(raw))) lines[index] = '    '
    pending = index + 1
  }
  return lines
}

function decisionBlocks(text: string, suggestRepair = true) {
  if (!text.replace(decisionFormatChars, '').trim()) return []
  try {
    const normalized = normalizedDecisionLines(text).join('\n').replace(leadingDecisionFormatChars, '')
    return normalized.split(decisionBlockSplit).map(block => {
      const [first = '', ...lines] = block.replace(decisionTrailingBlankLines, '').split('\n')
      const match = header.exec(first.replace(/\r$/, ''))
      if (!match) throw new JiraWorkInputError('Decision Questions must use D1 [Open]: … headers and labeled options or answers.')
      const [, id, state = '', prompt] = match
      const isAnswered = state.startsWith('Answered')
      const headerAnswer = isAnswered ? state.slice('Answered'.length).replace(/^[\s:,-]+/, '').trim() : ''
      const options: string[] = []
      let recommendation: string | undefined
      let answer: string | undefined
      let current: { value: string; kind: 'question' | 'option' | 'recommendation' | 'answer' } = { value: prompt ?? '', kind: 'question' }
      const flush = () => {
        if (current.kind === 'option') options.push(current.value)
        if (current.kind === 'recommendation') {
          if (recommendation !== undefined) throw new JiraWorkInputError(`Question ${id} has multiple recommendations`)
          recommendation = current.value
        }
        if (current.kind === 'answer') {
          if (answer !== undefined) throw new JiraWorkInputError(`Question ${id} has multiple answers`)
          answer = current.value
        }
      }
      let questionText = current.value
      for (const line of lines) {
        const field = decisionField.exec(line)
        if (field) {
          if (current.kind === 'question') questionText = current.value
          flush()
          const kind = field[1] === 'Option' ? 'option' : field[1] === 'Recommendation' ? 'recommendation' : 'answer'
          current = { kind, value: kind === 'answer' ? field[2] ?? '' : (field[2] ?? '').replace(/\r$/, '') }
        } else if (line.startsWith('    ')) current.value += '\n' + (current.kind === 'answer' ? line.slice(4) : line.slice(4).replace(/\r$/, ''))
        else if (line.replace(decisionFormatChars, '').trim()) {
          const preview = line.replace(/\r$/, '')
          const shown = preview.length > 120 ? `${preview.slice(0, 120)}...` : preview
          throw new JiraWorkInputError(
            `Invalid Decision Questions line in ${id}: ${JSON.stringify(shown)}. Expected "Option: ...", "Recommendation: ...", or "Answer: ..." at column 0 or indented 2 spaces, or a 4-space indented continuation line.`,
          )
        }
      }
      if (current.kind === 'question') questionText = current.value
      flush()
      if (isAnswered && answer === undefined && headerAnswer) answer = headerAnswer
      const parsed = question.safeParse({
        id,
        question: questionText,
        ...(options.length ? { options } : {}),
        ...(recommendation === undefined ? {} : { recommendation }),
        ...(answer === undefined ? {} : { answer }),
      })
      if (!parsed.success || isAnswered !== (answer !== undefined)) throw new JiraWorkInputError(`Invalid question or answer state in ${id}`)
      return parsed.data
    })
  } catch (error) {
    if (suggestRepair && error instanceof JiraWorkInputError) {
      const candidateId = findSingleMissingOpenMarker(text)
      if (candidateId) {
        throw new JiraWorkInputError(
          `${error.message} To repair a missing [Open] marker on ${candidateId}, use update_work with kind: "jira_edit" and repair_open_marker: "${candidateId}".`,
          { cause: error },
        )
      }
    }
    throw error
  }
}

export function extractDecisionRecommendation(item: Pick<JiraDecision, 'question' | 'options' | 'recommendation'>): string | null {
  if (item.recommendation?.trim()) return item.recommendation.trim()
  for (const line of item.question.split('\n')) {
    const match = /^\s*(?:recommendation|recommended)\s*:\s*(.+)$/i.exec(line)
    if (match?.[1]?.trim()) return match[1].trim()
  }
  const marked = (item.options ?? []).find(option => /\((?:recommended(?:\b[^)]*)?)\)|\[(?:recommended(?:\b[^\]]*)?)\]|^\s*recommended\s*:/i.test(option))
  return marked?.trim() ?? null
}

export function readJiraDecisions(text: string, suggestRepair = true): JiraDecision[] {
  // Blank separator lines are optional. Continuations within a value are indented.
  const decisions = decisionBlocks(text, suggestRepair)
  if (new Set(decisions.map(item => item.id)).size !== decisions.length) throw new JiraWorkInputError('Duplicate Decision question IDs')
  return decisions
}

function splitRawDecisionBlocks(text: string) {
  const headers = scanDecisionHeaders(text)
  if (!headers.length) return { prefix: text, blocks: [] as Array<{ id: string; raw: string }> }
  return {
    prefix: text.slice(0, headers[0]!.lineStart),
    blocks: headers.map((entry, index) => ({
      id: entry.id,
      raw: text.slice(entry.lineStart, index + 1 < headers.length ? headers[index + 1]!.lineStart : text.length),
    })),
  }
}

export function planDecisionOpenMarkerRepair(text: string, targetId: string) {
  if (!decisionId.safeParse(targetId).success) {
    throw new JiraWorkInputError(`Invalid Decision question ID: ${targetId}`)
  }
  const headers = scanDecisionHeaders(text)
  const matches = headers.filter(entry => entry.id === targetId)
  if (!matches.length) {
    throw new JiraWorkInputError(`Question ${targetId} was not found in Decision Questions`)
  }
  if (matches.length > 1) {
    throw new JiraWorkInputError(`Question ${targetId} appears multiple times in Decision Questions`)
  }
  const target = matches[0]!
  if (target.marked) {
    throw new JiraWorkInputError(`Question ${targetId} already has a [${target.state}] marker`)
  }
  const lines = text.split('\n')
  const targetIndex = headers.indexOf(target)
  const nextLine = targetIndex + 1 < headers.length ? headers[targetIndex + 1]!.lineIndex : lines.length
  if (decisionEntryHasAnswerLine(lines, target.lineIndex, nextLine)) {
    throw new JiraWorkInputError(`Question ${targetId} has an Answer line and cannot be repaired as [Open]`)
  }
  const repairedText = text.slice(0, target.insertOffset) + ' [Open]' + text.slice(target.insertOffset)
  return { insertOffset: target.insertOffset, repairedText }
}

export function verifyDecisionOpenMarkerRepair(oldText: string, newText: string, targetId: string, insertOffset: number) {
  const marker = ' [Open]'
  // (a) The new value minus the inserted marker equals the old value exactly.
  if (newText.slice(insertOffset, insertOffset + marker.length) !== marker ||
    newText.slice(0, insertOffset) + newText.slice(insertOffset + marker.length) !== oldText) {
    throw new JiraWorkInputError('Repaired Decision Questions text differs from the original outside the inserted [Open] marker')
  }
  // (b) The new value parses cleanly with readJiraDecisions.
  const parsedNew = readJiraDecisions(newText, false)
  // (c) Parse the old value with only the marker added in memory, and compare
  // every other entry both as parsed content and as raw text.
  const inMemoryRepaired = oldText.slice(0, insertOffset) + marker + oldText.slice(insertOffset)
  const parsedExpected = readJiraDecisions(inMemoryRepaired, false)
  const rawOld = splitRawDecisionBlocks(oldText)
  const rawNew = splitRawDecisionBlocks(newText)
  if (rawOld.prefix !== rawNew.prefix || rawOld.blocks.length !== rawNew.blocks.length ||
    parsedNew.length !== parsedExpected.length || parsedNew.length !== rawOld.blocks.length) {
    throw new JiraWorkInputError('Repaired Decision Questions entry structure changed outside the repaired marker')
  }
  let targetFound = false
  for (let index = 0; index < parsedNew.length; index++) {
    const expectedItem = parsedExpected[index]!
    const actualItem = parsedNew[index]!
    const oldBlock = rawOld.blocks[index]!
    const newBlock = rawNew.blocks[index]!
    if (expectedItem.id !== actualItem.id || oldBlock.id !== expectedItem.id || newBlock.id !== actualItem.id) {
      throw new JiraWorkInputError('Repaired Decision Questions entries changed order or IDs')
    }
    if (actualItem.id === targetId) {
      targetFound = true
      // (d) The named entry is open and has the same question, options and recommendation.
      if (actualItem.answer !== undefined ||
        actualItem.question !== expectedItem.question ||
        !isDeepStrictEqual(actualItem.options, expectedItem.options) ||
        actualItem.recommendation !== expectedItem.recommendation) {
        throw new JiraWorkInputError(`Repaired question ${targetId} did not preserve its open state, question, options, and recommendation`)
      }
    } else if (newBlock.raw !== oldBlock.raw || !isDeepStrictEqual(actualItem, expectedItem)) {
      throw new JiraWorkInputError(`Repairing ${targetId} would alter another Decision entry (${actualItem.id})`)
    }
  }
  if (!targetFound) {
    throw new JiraWorkInputError(`Repaired question ${targetId} was not found in parsed Decision Questions`)
  }
  return parsedNew
}

export function formatJiraDecisions(items: JiraDecision[]) {
  const multiline = (value: string) => value.replace(/\r\n/g, '\n').replace(/\n/g, '\n    ')
  return items.map(item => [
    `${item.id} [${item.answer ? 'Answered' : 'Open'}]: ${multiline(item.question)}`,
    ...(item.options ?? []).map(option => `  Option: ${multiline(option)}`),
    ...(item.recommendation ? [`  Recommendation: ${multiline(item.recommendation)}`] : []),
    ...(item.answer ? [`  Answer: ${item.answer.replace(/\n/g, '\n    ')}`] : []),
  ].join('\n')).join('\n\n')
}

export function editJiraDecisions(text: string, { add_questions = [], answers = [], repair_open_marker }: Pick<JiraEdit, 'add_questions' | 'answers' | 'repair_open_marker'>) {
  if (repair_open_marker !== undefined) {
    throw new JiraWorkInputError('repair_open_marker cannot be combined with add_questions or answers')
  }
  const prior = readJiraDecisions(text)
  const items = new Map(prior.map(item => [item.id, item]))
  for (const item of add_questions) {
    if (items.has(item.id)) throw new JiraWorkInputError(`Question ${item.id} already exists`)
    items.set(item.id, item)
  }
  for (const { id, answer } of answers) {
    const item = items.get(id)
    if (!item) throw new JiraWorkInputError(`Unknown question ${id}`)
    if (item.answer !== undefined) throw new JiraWorkInputError(`Question ${id} is already answered`)
    items.set(id, { ...item, answer })
  }
  return formatJiraDecisions([...items.values()])
}

export function jiraTransitionDestination(input: JiraTransition) {
  const [, destinations] = jiraTransitions[input.verb]
  if ('to' in input) return destinations.includes(input.to) ? input.to : undefined
  return destinations.length === 1 ? destinations[0] : undefined
}

type State = { status: string; owner: string | null; instructionText: string; decisions: string; blocker: boolean }
export function checkJiraTransition(current: State, input: JiraTransition) {
  const [from, destinations] = jiraTransitions[input.verb]
  const to = jiraTransitionDestination(input)
  if (!to || !from.includes(current.status as JiraStatus)) {
    throw new JiraWorkInputError(`${input.verb} is unavailable from ${current.status}; choose an allowed destination: ${destinations.join(', ')}`)
  }
  if (active.includes(to) && !current.owner) throw new JiraWorkInputError('Choose an Owner before entering a work status')
  if (current.blocker && work.includes(to) && to !== 'To Do') {
    throw new JiraWorkInputError('Clear the primary blocker before resuming work')
  }
  if ((to === 'Queued' || to === 'In Progress') && !current.instructionText.trim()) {
    throw new JiraWorkInputError('Queue and Start require instructions and a clear success condition')
  }
  if ((['In Progress', 'Ready for Review', 'Waiting for Prod Release', 'Verify in Prod'].includes(to) || ['Accept Final', 'Verify Passed', 'Complete Directly', 'Resolve Wait'].includes(input.verb)) && !input.evidence) {
    throw new JiraWorkInputError(`${input.verb} requires evidence of the stated outcome`)
  }
  if (['Reject Review', 'Verification Failed', 'Release Rejected', 'Cancel', 'Reopen'].includes(input.verb) && !input.reason) {
    throw new JiraWorkInputError(`${input.verb} requires a reason`)
  }
  if (dispositionVerbs.some(verb => verb === input.verb) && !('disposition' in input && input.disposition)) {
    throw new JiraWorkInputError(`${input.verb} requires the disposition of any live work`)
  }
  if (to === 'Verify in Prod' && (!('required_revision' in input) || !input.required_revision || input.required_revision !== input.live_revision)) {
    throw new JiraWorkInputError('Verify in Prod requires the exact required revision verified live')
  }
  if (to === 'Decision' && !readJiraDecisions(current.decisions).some(item => item.answer === undefined)) {
    throw new JiraWorkInputError('Add at least one open Decision question before requesting a decision')
  }
  if (input.verb === 'Answer Decision') {
    const items = readJiraDecisions(current.decisions)
    if (!items.length || items.some(item => item.answer === undefined)) throw new JiraWorkInputError('All Decision questions must be answered before leaving Decision with Answer Decision')
  }
  if (input.verb === 'Resolve Wait' && current.blocker) throw new JiraWorkInputError('Clear the primary blocker after it resolves')
  return to
}
