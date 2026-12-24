import { z } from 'zod'

export const QUESTION_INCOMPLETE = 'Inspector\'s question is incomplete. It has to ask again.'

export const ownerDecisionSchema = z.object({
  /** The question without its pointers. Null when Inspector left it empty. */
  question: z.string().min(1).nullable(),
  /** A request for more work or proof goes to the worker. */
  asks: z.enum(['owner', 'worker']),
  /** On a card that goes back: the work that is asked for, as a plain sentence. */
  to_fix: z.string().min(1).nullable(),
  /** Quotes that Inspector wrote on the lines below the question. */
  details: z.array(z.string().min(1)),
  what_was_done: z.string().min(1).nullable(),
  approved: z.object({ text: z.string().min(1), day: z.string().min(1).nullable() }).nullable(),
  /** The other open points of a question that covers more than one. */
  open_points: z.array(z.string().min(1)),
  /** False when the question does not show what it is about. */
  answerable: z.boolean(),
})
export type OwnerDecision = z.infer<typeof ownerDecisionSchema>

const said = z.string().trim().min(1)
const comparisonSchema = z.object({ comparison: z.object({
  what_was_done: said.nullable().catch(null),
  owner: z.object({ text: said, day: z.string().catch('') }).nullable().catch(null),
}) })
const findingsSchema = z.array(z.object({ state: z.string(), note: z.string().nullish(), remaining_gap: z.string().nullish() }))

const REQUEST = /^(?:(?:can|could|would) (?:you|the worker)\b(?! (?:please )?(?:accept|approve|authorize|allow|agree|decide)\b)|will (?:you|the worker) (?:please )?(?:provide|show|verify|obtain|collect|attach|supply|resolve|prove|get|share|confirm)\b)/i
const REQUEST_OPENING = /^(?:can|could|would|will) (?:you|the worker) (?:please )?/i
const MORE_IN_NOTES = /[\s,;(]*(?:\band\s+)?\b\w+\s+more(?:\s+\w+)?[\s,;]*\bsee the notes\b\)?/gi
const SHOWN_THING = /\b(?:the|this|these|that|those)\s+(?:\w+\s+){1,4}?(?:shown|listed|described|given|named|noted|mentioned|stated|quoted)\s+(?:below|above)\b(?!\s+[-+]?\d)/gi
const SHOWN_ELSEWHERE = /\b(?:shown|listed|described|given|named|noted|mentioned|stated|quoted|see|as)\s+(?:below|above)\b(?!\s+[-+]?\d)|\b(?:actions?|changes?|items?|points?|steps?)\s+(?:below|above)\s*[?.!]|\bsee (?:the )?(?:notes?|comments?|findings?|details)\b/i
const THIS_ACTION = /\b(?:this|these|that|those|such)\s+actions?\b/i
/** Words that can stand in any question. A question made only of these names nothing. */
const STOCK = new Set(('a an the this these that those such it its they them he she i we you your yours our owner worker is are was were be been do does did '
  + 'has have had may might can could shall should must will would need needs needed want what which who when how or and not no yes if with without '
  + 'for of to in on at by as so also still now here please proceed go ahead just now then today kindly continue see notes note comments comment details approve approves approved approval accept accepts accepted acceptable authorize authorized '
  + 'allow allowed agree confirm decide decision ok okay fine all right answer applies choice action actions change changes step steps item items part point '
  + 'points exception request question tested first below above shown listed described mentioned noted').split(' '))

const names = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).some(word => !STOCK.has(word))

/** Whether the question points at something outside its own words, such as "shown below". */
export const pointsElsewhere = (question: string) => SHOWN_ELSEWHERE.test(question)

/** Whether the words of the question alone say what it is about. */
export function namesItsSubject(question: string): boolean {
  if (pointsElsewhere(question) || /^(?:see|read|refer to|check) (?:the )?(?:reports?|attachments?|files?|documents?)[.!]?$/i.test(question.trim())) return false
  const pointer = THIS_ACTION.exec(question)
  return names(pointer ? question.slice(0, pointer.index) : question)
}

function openPoints(findings: unknown, question: string): string[] {
  const parsed = findingsSchema.safeParse(findings)
  const points = (parsed.success ? parsed.data : [])
    .filter(item => !['pass', 'waived', 'context'].includes(item.state))
    .map(item => item.remaining_gap?.trim() || item.note?.split(/\s\|\s/)[0]!.trim() || '').filter(Boolean)
  // One of them is the point that the question itself names.
  const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])
  const asked = wordsOf(question)
  const shared = points.map(point => [...wordsOf(point)].filter(word => asked.has(word)).length)
  return points.filter((_, index) => index !== shared.indexOf(Math.max(...shared)))
}

/**
 * What the owner is asked, and what it is about. The clip, the queue and the
 * card page all use this. Null when a result asks nothing.
 */
export function ownerDecision(result: {
  recommendation: { action: string; remaining_question: string | null }
  open_question?: unknown
  findings?: unknown
  exception_record?: unknown
} | null): OwnerDecision | null {
  if (!result) return null
  const { action, remaining_question } = result.recommendation
  const [first = '', ...details] = ((typeof result.open_question === 'string' && result.open_question.trim()) || remaining_question || '')
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!first && action !== 'needs_owner') return null

  const parsed = comparisonSchema.safeParse(result.exception_record)
  const { what_was_done, owner } = parsed.success ? parsed.data.comparison : { what_was_done: null, owner: null }
  const content = Boolean(what_was_done && namesItsSubject(what_was_done)) || details.some(namesItsSubject)
  const single = first.replace(MORE_IN_NOTES, '').trim()
  const question = (content ? single.replace(SHOWN_THING, 'this') : single) || null
  const returned = action === 'return'
  const asks = action === 'gathering' || REQUEST.test(first) || (returned && !single.endsWith('?')) ? 'worker' : 'owner'
  const work = returned && asks === 'worker' ? question?.replace(REQUEST_OPENING, '').replace(/\?$/, '.') : null
  const open_points = single !== first && asks === 'owner' ? openPoints(result.findings, single) : []
  return {
    question,
    asks,
    to_fix: work ? work.charAt(0).toUpperCase() + work.slice(1) : null,
    details,
    what_was_done,
    approved: owner && { text: owner.text, day: /^\d{4}-\d{2}-\d{2}$/.test(owner.day) ? owner.day : null },
    open_points,
    // While evidence is still gathered nothing is asked of the owner.
    answerable: action === 'gathering' || (question !== null && (content || namesItsSubject(question))
      && (single === first || asks === 'worker' || open_points.length > 0)),
  }
}
