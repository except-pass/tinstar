import { stripTechnicalIdsFromQuestion } from '../../inspector/reviewer/recommendations'

const REQUEST_WORDS = 15
const MOMENT_WORDS = 18
const QUESTION_WORDS = 26
const ACTION_WORDS = 15

const KIND_PREFIX = /^(?:bug|fix|hotfix|feature|task|story|chore|spike|epic|improvement|request)\s*(?:[:–—]|-\s)\s*/i
/** "Product name — do this": at most four words before a spaced dash. */
const PRODUCT_PREFIX = /^(?:[\p{L}\d./&+]+\s+){1,4}[–—-]\s+(?=\S)/u
/** Card numbers, links and commit ids are for reading, not for listening. */
const CARD_PREFIX = /^[A-Z][A-Z0-9_]*-\d+\s*[:–—-]?\s+/
const NOT_SPOKEN = /\b[A-Z][A-Z0-9_]+-\d+\b|https?:\/\/|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i
const LIST_REMAINDER = /\bsee the notes\b|\band \d+ more\b|\b(?:\w+|\d+) more items\b/i
/** Sentences the review tools fill in by themselves. They ask the owner nothing. */
const MACHINE_TEXT = /^(?:collect|gather|obtain|get|request|wait|open and verify)\b|\bindependent proof\b|\bmissing evidence\b|\bcriterion\b/i
/** A request for more evidence goes to the worker, not to the owner. */
const ASKS_FOR_EVIDENCE = /^(?:can|could|will|would) (?:you|the worker) (?:please )?(?:provide|show|verify|obtain|collect|attach|supply|resolve|prove|get|share|confirm)\b/i

const words = (text: string) => text.split(/\s+/).filter(Boolean).length
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** The first complete sentence, or null when it is too long to say or holds a card number, link or commit id. Never cuts a sentence. */
export function oneSentence(text: string | null | undefined, maxWords: number, filenames: string[] = []): string | null {
  let line = text?.split(/\r?\n/).map(item => item.trim()).find(Boolean) ?? ''
  for (const name of filenames) line = line.split(name).join('the recording')
  line = stripTechnicalIdsFromQuestion(line, ['no-criteria'])
  const sentence = line.split(/(?<=[.!?])\s+(?=[\p{Lu}\d'"“])/u)[0]!.replace(/[\s,;:–—-]+$/, '').trim()
  if (!sentence || words(sentence) > maxWords || /…|\.\.\./.test(sentence) || NOT_SPOKEN.test(sentence)) return null
  return capital(/[.!?]$/.test(sentence) ? sentence : `${sentence}.`)
}

/** What was asked, from the first text that can be said in one short sentence. */
export function requestSentence(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    let text = candidate?.trim() ?? ''
    for (let before = ''; before !== text;) {
      before = text
      text = text.replace(CARD_PREFIX, '').replace(KIND_PREFIX, '').replace(PRODUCT_PREFIX, '')
    }
    const sentence = oneSentence(text.replace(/\s*\([^()]*\)\s*$/, ''), REQUEST_WORDS)
    if (sentence) return sentence
  }
  return null
}

export function momentSentence(moment: { text: string | null; label: string | null; at: string | null; reported?: boolean }, filenames: string[]): string | null {
  const said = oneSentence(moment.text, MOMENT_WORDS, filenames)
  // The viewer still has to judge a worker's claim, so it is not spoken as a fact.
  if (said) return moment.reported ? `The worker reports: ${said}` : said
  if (moment.label) {
    // Keep names and abbreviations as written. Only an ordinary first capital goes.
    const label = /^\p{Lu}\p{Ll}/u.test(moment.label) ? moment.label.charAt(0).toLowerCase() + moment.label.slice(1) : moment.label
    return `Watch for the ${label}.`
  }
  return moment.at ? `Watch what happens at ${moment.at}.` : null
}

/** The open question only when it really asks the owner something. */
export function ownerQuestion(text: string | null | undefined): string | null {
  const whole = text?.trim() ?? ''
  if (LIST_REMAINDER.test(whole) || MACHINE_TEXT.test(whole) || ASKS_FOR_EVIDENCE.test(whole)) return null
  const sentence = oneSentence(whole, QUESTION_WORDS)
  return sentence?.endsWith('?') ? sentence : null
}

export function actionSentence(text: string | null | undefined): string | null {
  const whole = text?.trim() ?? ''
  if (LIST_REMAINDER.test(whole) || MACHINE_TEXT.test(whole)) return null
  const sentence = oneSentence(whole, ACTION_WORDS)
  return sentence && !sentence.endsWith('?') ? `The suggestion: ${sentence}` : null
}
