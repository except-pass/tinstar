import type {
  ConflictingCommentFinding,
  EpisodeInterpretation,
  EpisodeOwnerAction,
  EpisodeScopeMarkers,
  OwnerProvenanceSource,
  PlanCriterion,
  RawStatusChange,
  RawWorkCardRecord,
  RawWorkComment,
  RecordedOwnerDecision,
  RelayedAnswerEvaluation,
  RelayedOwnerAnswer,
  ReviewEpisode,
} from './types'

const OWNER_RECEIPT_RE = /^(Accept Review|Accept Final|Reject Review)\s+via Tin Star\s*\(([^)]+)\)(?:\r?\n([\s\S]*))?$/i
const REVIEW_PAGE_NOTE_RE = /(?:\n(Accept Review|Accept Final|Reject Review))?\n\([^)\n]+\)\nvia Tin Star \((tinsnips-(?:owner|test):[^)]+)\)\s*$/i

/** Old receipts start with the verb. Review-page notes start with the owner's words. */
function ownerReceipt(body: string): { action: 'Accept Review' | 'Accept Final' | 'Reject Review'; actor: string; rest?: string } | null {
  const old = body.match(OWNER_RECEIPT_RE)
  if (old) return { action: old[1] as 'Accept Review' | 'Accept Final' | 'Reject Review', actor: old[2]!.trim(), rest: old[3] }
  const text = body.trim()
  const page = text.match(REVIEW_PAGE_NOTE_RE)
  if (!page) return null
  const actor = page[2]!.trim()
  if (page[1] === 'Accept Review' || page[1] === 'Accept Final') return { action: page[1], actor, rest: text }
  if (!page[1] && /^Accepted on the review page\./.test(text)) return null
  const reason = text.slice(0, page.index).trim()
  return reason ? { action: 'Reject Review', actor, rest: `Reason: ${reason}` } : null
}
const SUBMIT_REVIEW_RE = /^Submit for Review\s+via Tin Star\s*\(([^)]+)\)(?:\r?\n([\s\S]*))?$/i
export function isReviewSubmission(body: string): boolean {
  return SUBMIT_REVIEW_RE.test(body.trim()) || /^Submit for Review(?:\s+build)?:/i.test(body.trim())
}

const ANSWER_DECISION_RE = /^Answer Decision\s*(?:\((?<decisionId>[^)]+)\))?\s*via Tin Star\s*\((?<actor>[^)]+)\)(?:\r?\n(?<rest>[\s\S]*))?$/i
const URL_RE = /https?:\/\/[^\s)>"']+/g

const ATTACHMENT_RECEIPT_RE = /^Attached .+? \(\d+ bytes\) via Tin Star \([^)\n]+\)(?: \[Jira attachment \d+\])?[ \t]*(?:\r?\n|$)/i
const REGRESSION_CHECK_RE = /\bregression\s+(?:tests?|suites?|checks?|runs?|coverage)\b/gi
const CLOSED_QUESTION_RE = /(^|[.!?;:]\s+|\n)[ \t]*(?:[-*]\s+)?D[1-9]\d*[ \t]+withdrawn\b/gi

const ALWAYS_CANCEL_CONFLICT_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bblocker\b/i, label: 'blocker' },
  { re: /\bprod(?:uction)?\s+hold\b|\bdo\s+not\s+(?:release|deploy|merge|ship)\b/i, label: 'production hold' },
  { re: /\bfailed\s+in\s+prod|\bregression\b|\bregressed\b|\breverted?\b|\bfailed\s+site\s+lookup\b|\bwould\s+remove\s+every\b|\bnew\s+(?:fault|bug|failure|defect)\b|\bbroken\b|\bdid\s+not\s+pass\b|\bfails\s+(?:in|on|to|check|test)\b/i, label: 'new fault or regression' },
  { re: /\bnot\s+merged\b|\bcancelled\b|\bwithdrawn?\b|\bretract(?:ed|ing)?\b|\bdo\s+not\s+accept\b|\bclaim\s+(?:is\s+)?(?:invalid|false|wrong)\b|\bno\s+longer\s+(?:valid|passing|working)\b/i, label: 'withdrawn claim' },
]

const NARROWING_OR_CORRECTION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bcorrection(?:\s+to)?\b|\bclarif(?:y|ication)\b|\bonly\s+tested\b|\bwhat\s+was\s+tested\b|\bdid\s+not\s+test\b|\blimited\s+to\b|\bnarrows?\b/i, label: 'scope correction' },
  { re: /\bnot\s+verified\b/i, label: 'unverified aspect' },
]

export function hasReviewConflict(body: string): boolean {
  return ALWAYS_CANCEL_CONFLICT_PATTERNS.some(pattern => pattern.re.test(body))
    || NARROWING_OR_CORRECTION_PATTERNS.some(pattern => pattern.re.test(body))
}

function fieldLines(body: string | undefined): { reason: string | null; evidence: string | null } {
  if (!body) return { reason: null, evidence: null }
  const reasonMatch = body.match(/^Reason:\s*(.+)$/m)
  const evidenceMatch = body.match(/^Evidence:\s*(.+)$/m)
  return {
    reason: reasonMatch?.[1]?.trim() ?? null,
    evidence: evidenceMatch?.[1]?.trim() ?? null,
  }
}

export function extractUrls(texts: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  for (const text of texts) {
    if (!text) continue
    for (const match of text.match(URL_RE) ?? []) {
      const cleaned = match.replace(/[.,;:!?]+$/, '')
      if (cleaned) seen.add(cleaned)
    }
  }
  return [...seen]
}

export function cardProjects(keys: Iterable<string>): Set<string> {
  const projects = new Set<string>()
  for (const key of keys) {
    const prefix = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/.exec(key)?.[1]
    if (prefix) projects.add(prefix)
  }
  return projects
}

export function extractRelatedKeys(
  cardKey: string,
  texts: Array<string | null | undefined>,
  allowedProjects?: ReadonlySet<string>,
): string[] {
  const projects = cardProjects([cardKey])
  const keys = new Set<string>()
  for (const text of texts) {
    if (!text) continue
    for (const [key, prefix] of text.matchAll(/\b([A-Z][A-Z0-9_]*)-[1-9]\d*\b/g)) {
      if (key !== cardKey && (projects.has(prefix!) || allowedProjects?.has(prefix!))) keys.add(key)
    }
  }
  return [...keys].sort()
}

export function inferCardKey(record: RawWorkCardRecord): string {
  const { card } = record
  if (typeof card.key === 'string' && card.key.trim()) return card.key.trim()
  if (typeof card.source?.displayKey === 'string' && card.source.displayKey.trim()) {
    return card.source.displayKey.trim()
  }
  if (typeof card.url === 'string') {
    const match = card.url.match(/\/browse\/([A-Z][A-Z0-9_]*-[1-9]\d*)/)
    if (match?.[1]) return match[1]
  }
  return card.id
}

export function inferProductScope(record: RawWorkCardRecord): string {
  const labels = Array.isArray(record.card.labels) ? record.card.labels : []
  if (labels[0]) return labels[0]
  const area = typeof record.card.area === 'string' ? record.card.area.trim().toLowerCase() : ''
  if (area) return area
  return 'general'
}

export function isSyntheticOrFixture(record: RawWorkCardRecord): { excluded: boolean; reason: string | null } {
  if (record.card.source?.synthetic === true) {
    return { excluded: true, reason: 'Synthetic board item excluded from historical review training' }
  }
  const labels = (record.card.labels ?? []).map(l => l.toLowerCase())
  if (labels.some(l => l === 'fixture' || l === 'test-fixture' || l === 'synthetic')) {
    return { excluded: true, reason: 'Fixture label excluded from historical review training' }
  }
  return { excluded: false, reason: null }
}

export function classifyOwnerSource(actor: string, body: string): OwnerProvenanceSource {
  const clean = actor.trim().toLowerCase()
  if (clean === 'owner-chatgpt') {
    // Automated workers/relays can also post under `(owner-chatgpt)`; treat as
    // explicit owner provenance only when a Tin Star receipt or `Owner words:` confirms owner authorship.
    if (/^(Accept Review|Accept Final|Reject Review|Answer Decision(?:\s*\([^)]+\))?)\s+via Tin Star\s*\(owner-chatgpt\)/i.test(body)) {
      return 'owner-chatgpt'
    }
    if (/^Owner words:\s*\S+/m.test(body)) {
      return 'owner-chatgpt'
    }
    return 'unknown'
  }
  if (clean === 'owner' || clean.startsWith('owner:') || clean.startsWith('tinsnips-owner:')) {
    return 'owner-chatgpt'
  }
  if (/^Owner\b/i.test(body)) return 'owner-comment'
  if (clean.startsWith('firstmate')) return 'firstmate-relay'
  return 'unknown'
}

export function isRoutingOnlyMove(action: string, actor: string, reason: string | null): boolean {
  if (!reason) return false
  if (/^Routing only:/i.test(reason)) return true
  if (action === 'Reject Review' && actor.toLowerCase().startsWith('firstmate') && /\bmoving through queued\b/i.test(reason)) {
    return true
  }
  return false
}

export function classifyInterpretation(
  action: EpisodeOwnerAction,
  reason: string | null,
  contextText: string,
): EpisodeInterpretation {
  const reasonText = (reason ?? '').toLowerCase()
  const combined = `${reason ?? ''}\n${contextText}`.toLowerCase()
  if (action === 'Routing Move') return 'routing_exclusion'
  if (action === 'Reject Review') {
    if (/\bevery\b|\bfull scope\b|\bscope\b|\bbinding instruction\b|\bomitted\b/i.test(reasonText)) return 'scope_failure'
    if (/\btimed?[ -]?out\b|\bretry\b|\bfailed step\b|\bnot verified\b/i.test(reasonText)) return 'failed_step'
    if (/\bmissing\b|\bno proof\b|\bincomplete\b|\bunverified\b|\bsend-back\b|\boutstanding verification\b/i.test(reasonText)) return 'missing_proof'
    if (/\btimed?[ -]?out\b|\bfailed step\b/i.test(combined)) return 'failed_step'
    return 'missing_proof'
  }
  if (action === 'Accept Review' || action === 'Accept Final') {
    if (/\bwaiv(?:e|ed|er)\b/i.test(reasonText) || /\bwaiv(?:e|ed|er)\b/i.test(combined)) return 'waiver'
    if (/\bsplit\b|\btracked separately\b|\bseparate(?:ly)?\b|\bfollow-?up\b|\bfollow-on\b|\bremains with\b/i.test(reasonText)) return 'split_scope'
    if (/\bbounded\b/i.test(reasonText)) return 'bounded_pass'
    if (/\bsubstitute\b|\bemulat(?:ed|ion)\b|\bequivalent\b/i.test(reasonText)) return 'substitute'
    if (/\badministrative\b|\bcloseout\b/i.test(reasonText)) return 'administrative'
    if (/\bno live\b|\bexception\b|\bwithout\b/i.test(reasonText)) return 'exception'
    if (/\bexplicitly accepted\b/i.test(reasonText)) return 'pass'
    if (/\bsplit\b|\btracked separately\b|\bfollow-on\b/i.test(combined)) return 'split_scope'
    return 'pass'
  }
  return 'unknown'
}

export function detectScopeMarkers(comments: RawWorkComment[], description: string | null | undefined, flagged = false): EpisodeScopeMarkers {
  const corpus = [description ?? '', ...comments.map(c => c.body ?? '')].join('\n').toLowerCase()
  return {
    splitScope: /\bsplit\b|\btracked separately\b|\bseparate(?:ly)? in\b|\bfollow-on\b/.test(corpus),
    waived: /\bwaiv(?:e|ed|er)\b/.test(corpus),
    superseded: /\bsuperseded\b|\breplaced by\b/.test(corpus),
    hasException: /\bexception\b|\bno live\b|\bowner accepts existing evidence\b/.test(corpus),
    hasTimeoutOrFailedStep: /\btimed[- ]out\b|\btimeout\b|\bfailed step\b/.test(corpus),
    hasProductionHold: flagged || /\bprod(?:uction)?\s+hold\b|\bblocker for\b|\bdo not release\b/.test(corpus),
  }
}

/** Written by the test copy of the review page. It says nothing about what the owner wants. */
const isTestIdentityNote = (body: string) => {
  const text = body.trim()
  return /^[^(\r\n]+ via Tin Star \(tinsnips-test:/i.test(text) || /\nvia Tin Star \(tinsnips-test:[^)]+\)\s*$/i.test(text)
}

export function isOwnerAuthoredComment(body: string): boolean {
  if (isTestIdentityNote(body)) return false
  const receipt = ownerReceipt(body)
  if (receipt && classifyOwnerSource(receipt.actor, body) === 'owner-chatgpt') return true
  return /^Owner(?:\s+words)?:/im.test(body)
}

/**
 * Extract recorded owner decisions (`Answer Decision (Dn) via Tin Star (...)`)
 * that pass `classifyOwnerSource`, leaving other owner-signed text unclear.
 */
export function extractRecordedOwnerDecisions(
  comments: RawWorkComment[],
  cardUrl?: string | null,
): RecordedOwnerDecision[] {
  const byNumber = new Map<string, RecordedOwnerDecision>()
  let fallbackIndex = 0
  for (const comment of comments) {
    const body = comment.body?.trim()
    if (!body) continue
    const match = ANSWER_DECISION_RE.exec(body)
    if (!match) continue
    const actor = match.groups?.actor ?? ''
    if (classifyOwnerSource(actor, body) !== 'owner-chatgpt') continue
    fallbackIndex++
    const number = match.groups?.decisionId?.trim() || `D${fallbackIndex}`
    const rest = match.groups?.rest ?? ''
    const optionMatch = rest.match(/^(?:Chosen option|Option|Choice|Decision):\s*(.+)$/im)
    const ownerWordsMatch = rest.match(/^Owner words:\s*(.+)$/im)
    const commentLink = cardUrl?.trim()
      ? `${cardUrl.trim().replace(/[?#].*$/, '')}?focusedCommentId=${encodeURIComponent(comment.id)}`
      : null
    const entry: RecordedOwnerDecision = {
      number,
      date: comment.created_at,
      chosen_option: optionMatch?.[1]?.trim() ?? null,
      owner_words: ownerWordsMatch?.[1]?.trim() ?? rest.trim(),
      comment_id: comment.id,
      ...(commentLink ? { comment_link: commentLink } : {}),
    }
    const key = number.toUpperCase()
    const prev = byNumber.get(key)
    const prevMs = prev ? Date.parse(prev.date) : NaN
    const curMs = Date.parse(entry.date)
    if (!prev || !(Number.isFinite(prevMs) && Number.isFinite(curMs) && prevMs > curMs)) {
      byNumber.set(key, entry)
    }
  }
  return [...byNumber.values()]
}

const RELAYED_VIA_HEADER_RE = /^[^(\r\n]+?\s+via Tin Star\s*\((?<actor>[^)]+)\)(?:\r?\n(?<rest>[\s\S]*))?$/i
const RELAYED_OWNER_QUOTE_RE =
  /^(?:Owner\s+(?:said|answered|replied|confirmed|wrote|approved|decided|told\s+us)|(?:Relayed|Quoted)\s+owner\s+(?:answer|words|reply|decision))(?:\s*\((?:recorded\s+by\s+)?(?<recorder>[^)]+)\))?\s*[:\-]\s*(?<quote>.+)$/im
const RELAYED_OWNER_QUOTED_SPEECH_RE =
  /^Owner\s+(?:said|answered|replied|confirmed|wrote|approved|decided)\s*["'“](?<quote>[^"'”]+)["'”](?:\s*\((?:recorded\s+by\s+)?(?<recorder>[^)]+)\))?/im
const RELAYED_BY_LINE_RE =
  /^(?:Recorded|Relayed|Noted)\s+by\s+(?<recorder>[^:\n]+?)\s*:\s*Owner\s+(?:said|answered|words|replied|confirmed)\s*[:\-]\s*(?<quote>.+)$/im
const RELAYED_UNQUOTED_CLAIM_RE =
  /^(?:(?:Owner\s+(?:said|answered|replied|confirmed|wrote|approved|decided|told\s+us)|(?:Relayed|Quoted)\s+owner\s+(?:answer|words|reply|decision))(?:\s*\([^)]*\))?\s*[:\-]\s*(?:""|''|“”)?\s*$|Owner\s+words\s*:\s*(?:""|''|“”)?\s*$|Owner\s+answered\s+(?:decision\s+)?[a-z]+\d+\b)/im
const POINTING_NOTE_RE =
  /^\s*(?<decisionId>D[1-9]\d*)\s*(?:(?:answered|settled|resolved)(?:\s+by\s+[^:=]+)?(?:\s+as\s+|\s*[:=]\s*)|=\s*)(?<opt>.+)\s*$/i
const POINTING_WITHDRAWN_RE =
  /^\s*(?<decisionId>D[1-9]\d*)\s+withdrawn\b/i
const STATUS_ONLY_RELAYED_RE =
  /^(?:(?:decision\s+)?[a-z]+\d+\s+(?:was\s+|is\s+|marked\s+(?:as\s+)?|recorded\s+(?:as\s+)?)?|(?:owner|it|this)\s+(?:was\s+|is\s+)?|(?:marked|recorded)\s+(?:as\s+)?)?(?:answered|withdrawn|settled)(?:\s+by\s+[^\n.!?]+)?[.!]?$/i
const CONTRADICT_WITHDRAW_OR_LIMIT_RE =
  /\b(?:withdraw(?:n|s|ing)?|retract(?:ed|s|ing)?|cancel(?:led|s|ing)?|revok(?:e|ed|es|ing)|rescind(?:ed|s|ing)?|supersed(?:e|ed|es|ing)|overrid(?:e|es|den|ing)|replac(?:e|ed|es|ing)|changed?\s+(?:my\s+|their\s+|the\s+)?mind|no\s+longer|do\s+not\s+(?:accept|waive|skip|use|approve)|don't\s+(?:accept|waive|skip|use|approve)|not\s+(?:waived|approved|accepted|for\s+prod)|must\s+still|still\s+(?:need|require[sd]?|must)|only\s+(?:for|on|in|if|when|until)|limit(?:ed|s|ing)?\b[\s\S]{0,40}\bto\b|narrow(?:ed|s)?|except\b|unless\b|instead\b|rather\s+than|hold\b|stop\b|reject(?:ed|s)?|disagree|wrong|invalid)\b/i
const PURE_AGREEMENT_RE = /^(?:confirmed|agreed|yes|ok|okay|looks good|same|ack)[.!]?$/i

const MONTH_INDEX: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
}

const DOMAIN_STOP_WORDS = new Set([
  'this', 'that', 'with', 'from', 'they', 'them', 'have', 'been', 'will', 'would',
  'could', 'should', 'what', 'when', 'where', 'which', 'there', 'their', 'about',
  'into', 'only', 'also', 'just', 'more', 'some', 'owner', 'card', 'check', 'test',
  'work', 'review', 'answer', 'decision', 'comment', 'chat', 'quote', 'note',
  'direct', 'approval', 'update', 'directive', 'instruction', 'coordinator',
  'worker', 'please', 'ahead', 'these', 'those', 'other', 'sites', 'proceed',
])

export function formatPlainDay(date: string | null | undefined): string | null {
  const trimmed = date?.trim()
  if (!trimmed) return null
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(trimmed)
  if (dayMatch) {
    const year = Number(dayMatch[1])
    const month = Number(dayMatch[2])
    const day = Number(dayMatch[3])
    const check = new Date(Date.UTC(year, month - 1, day))
    if (
      check.getUTCFullYear() !== year
      || check.getUTCMonth() + 1 !== month
      || check.getUTCDate() !== day
    ) {
      return null
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  }
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return null
  return dayMatch ? `${dayMatch[1]}-${dayMatch[2]}-${dayMatch[3]}` : new Date(ms).toISOString().slice(0, 10)
}

function formatValidYmd(year: number, month: number, day: number): string | null {
  const check = new Date(Date.UTC(year, month - 1, day))
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() + 1 !== month
    || check.getUTCDate() !== day
  ) {
    return null
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function extractDateFromSentence(text: string, fallbackCommentDate: string): string {
  const isoMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text)
  if (isoMatch) {
    const valid = formatPlainDay(isoMatch[1])
    if (valid) return valid
  }

  const fallbackDay = formatPlainDay(fallbackCommentDate)
  const fallbackYear = fallbackDay ? Number(fallbackDay.slice(0, 4)) : null
  const fallbackMonth = fallbackDay ? Number(fallbackDay.slice(5, 7)) : null

  const monthFirst = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i.exec(text)
  const dayFirst = monthFirst
    ? null
    : /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?(?:,?\s*(\d{4}))?\b/i.exec(text)

  const match = monthFirst ?? dayFirst
  if (match) {
    const monthStr = (monthFirst ? match[1] : match[2])!.toLowerCase().replace(/\.$/, '')
    const dayNum = Number(monthFirst ? match[2] : match[1])
    const yearExplicit = match[3] ? Number(match[3]) : null
    const monthNum = MONTH_INDEX[monthStr]
    if (monthNum) {
      const yearNum = yearExplicit ?? (
        fallbackYear !== null
          ? (fallbackMonth !== null && monthNum > fallbackMonth + 6 ? fallbackYear - 1 : fallbackYear)
          : null
      )
      if (yearNum !== null) {
        const ymd = formatValidYmd(yearNum, monthNum, dayNum)
        if (ymd) return ymd
      }
    }
  }

  return fallbackCommentDate
}

function stripOuterQuotes(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === '“' && last === '”') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
}

export function isStatusOnlyRelayedStatement(text: string): boolean {
  const cleaned = stripOuterQuotes(text).replace(/\s+/g, ' ').trim()
  return Boolean(cleaned) && STATUS_ONLY_RELAYED_RE.test(cleaned)
}

function normalizeComparableText(text: string | null | undefined): string {
  return stripOuterQuotes(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildOwnerNameAlternation(ownerName?: string | null): string {
  const names = ['owner']
  if (ownerName?.trim()) {
    const cleaned = ownerName.trim().replace(/^owner:\s*/i, '').replace(/^@/, '').trim()
    if (cleaned && cleaned.toLowerCase() !== 'owner') {
      names.push(cleaned)
    }
  }
  return names.map(n => escapeRegExp(n).replace(/\s+/g, '\\s+')).join('|')
}

function splitQuoteAware(body: string, splitSentences: boolean): string[] {
  const parts: string[] = []
  let start = 0
  let inDouble = false
  let inCurlyDouble = false
  let inSingle = false
  let parenDepth = 0

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (inDouble) {
      if (ch === '"') inDouble = false
      continue
    }
    if (inCurlyDouble) {
      if (ch === '”') inCurlyDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '“') {
      inCurlyDouble = true
      continue
    }
    if (ch === "'") {
      const prev = i === 0 ? '' : body[i - 1]!
      if (i === 0 || /[\s:(\-,[]/.test(prev)) {
        inSingle = true
      }
      continue
    }
    if (ch === '(') {
      parenDepth++
      continue
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--
      continue
    }
    if (ch === '\n' || ch === '\r') {
      const chunk = body.slice(start, i).trim()
      if (chunk) parts.push(chunk)
      if (ch === '\r' && body[i + 1] === '\n') i++
      start = i + 1
      parenDepth = 0
      continue
    }
    if (splitSentences && parenDepth === 0 && (ch === '.' || ch === '!' || ch === '?')) {
      const next = body[i + 1] ?? ''
      if (!next || /\s/.test(next)) {
        const chunk = body.slice(start, i + 1).trim()
        if (chunk) parts.push(chunk)
        start = i + 1
      }
    }
  }
  const tail = body.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

const splitQuoteAwareLines = (body: string) => splitQuoteAware(body, false)
const splitQuoteAwareSentences = (body: string) => splitQuoteAware(body, true)

interface QuotedSpan {
  quote: string
  start: number
  end: number
}

function findQuotedSpans(sentence: string): QuotedSpan[] {
  const spans: QuotedSpan[] = []
  let i = 0
  while (i < sentence.length) {
    const ch = sentence[i]!
    if (ch === '"' || ch === '“') {
      const close = ch === '"' ? '"' : '”'
      const end = sentence.indexOf(close, i + 1)
      if (end > i) {
        spans.push({ quote: sentence.slice(i + 1, end).trim(), start: i, end: end + 1 })
        i = end + 1
        continue
      }
    } else if (ch === "'") {
      const prev = i === 0 ? '' : sentence[i - 1]!
      if (i === 0 || /[\s:(\-,[]/.test(prev)) {
        let end = -1
        for (let j = i + 1; j < sentence.length; j++) {
          if (sentence[j] === "'" && (j + 1 === sentence.length || /[\s).,;:!?]/.test(sentence[j + 1]!))) {
            end = j
            break
          }
        }
        if (end > i) {
          spans.push({ quote: sentence.slice(i + 1, end).trim(), start: i, end: end + 1 })
          i = end + 1
          continue
        }
      }
    }
    i++
  }
  return spans
}

function stripQuotedSpans(sentence: string, spans: QuotedSpan[]): string {
  if (spans.length === 0) return sentence
  let out = ''
  let pos = 0
  for (const span of spans) {
    out += sentence.slice(pos, span.start)
    pos = span.end
  }
  out += sentence.slice(pos)
  return out
}

function hasNegativeOwnerSentenceGuard(outsideQuotes: string, ownerAlt: string): boolean {
  const trimmed = outsideQuotes.trim()
  if (/\?\s*$/.test(trimmed)) return true
  if (/\b(?:did\s+not|didn't|never|has\s+not|hasn't|have\s+not|haven't|not\s+yet)\s+(?:say|said|answer|answered|reply|replied|confirm|confirmed|approve|approved|write|wrote|give|gave|agree|agreed|decide|decided|tell|told)\b/i.test(trimmed)) {
    return true
  }
  if (new RegExp(`\\b(?:not\\s+approved|not\\s+confirmed|without\\s+(?:the\\s+)?(?:${ownerAlt})(?:'s|’s)?\\s*(?:approval|confirmation|reply|answer)|no\\s+(?:${ownerAlt})\\s+(?:reply|answer|approval|confirmation))\\b`, 'i').test(trimmed)) {
    return true
  }
  if (new RegExp(`\\b(?:asked|asking|ask|waiting\\s+(?:for|on)|needs?|pending|awaiting)\\s+(?:the\\s+)?(?:${ownerAlt})\\b`, 'i').test(trimmed)) {
    return true
  }
  if (new RegExp(`\\b(?:${ownerAlt})\\s+(?:(?:was|is|were|are|being)\\s+)?asked\\b`, 'i').test(trimmed)) {
    return true
  }
  if (new RegExp(`\\b(?:${ownerAlt})\\s+(?:should|must|needs?\\s+to|has\\s+to|have\\s+to|ought\\s+to|would\\s+(?:have\\s+to|need\\s+to)|will\\s+(?:need\\s+to\\s+)?(?:say|confirm|approve|answer|decide))\\b`, 'i').test(trimmed)) {
    return true
  }
  return false
}

function isAttributedOwnerQuoteSpan(
  sentence: string,
  span: QuotedSpan,
  ownerAlt: string,
): boolean {
  if (!span.quote || isStatusOnlyRelayedStatement(span.quote)) return false
  const rawBefore = sentence.slice(0, span.start)
  const rawAfter = sentence.slice(span.end)
  const before = rawBefore
    .replace(/^(?:Reason|Note|Update|Context|Summary|Details|Evidence)\s*:\s*/i, '')
    .replace(/^(?:Recorded|Relayed|Noted)\s+by\s+[^:\n]+?\s*:\s*/i, '')

  const ownerRe = new RegExp(`\\b(?:${ownerAlt})\\b`, 'i')
  if (!ownerRe.test(before)) return false

  // Case A: Colon or dash attribution right before the quote (e.g. `Owner answer ...:`, `The owner (...):`, `OWNER DIRECTIVE - ...:`)
  if (/[:\-—]\s*$/.test(before)) {
    return new RegExp(`^(?:the\\s+)?(?:${ownerAlt})\\b|^(?:relayed|quoted)\\s+(?:${ownerAlt})\\b`, 'i').test(before.trimStart())
  }

  // Case B: Parenthetical quote immediately after an owner approval/instruction/OK/answer phrase
  if (rawBefore.trimEnd().endsWith('(') && rawAfter.trimStart().startsWith(')')) {
    return new RegExp(
      `\\b(?:${ownerAlt})(?:'s|’s)?\\b[\\s\\S]{0,140}?\\b(?:ok|okay|approval|approved|instruction|instructed|answer(?:ed)?|directive|update|reply|replied|decision|decided|confirmed|said|wrote|told\\s+us)\\b`,
      'i',
    ).test(before)
  }

  // Case C: Direct speech verb right before the quote (`The owner said "..."`)
  return new RegExp(
    `\\b(?:${ownerAlt})\\s+(?:said|answered|replied|confirmed|wrote|approved|decided|told\\s+us)\\s*$`,
    'i',
  ).test(before)
}

function extractInlineQuoteFromText(text: string): { quote: string; attribution: string } | null {
  const match = text.match(/^Owner words:\s*(?<quote>.+)$/im)
    ?? text.match(RELAYED_BY_LINE_RE)
    ?? text.match(RELAYED_OWNER_QUOTE_RE)
    ?? text.match(RELAYED_OWNER_QUOTED_SPEECH_RE)
  const raw = match?.groups?.quote
  if (!match || !raw) return null
  const quote = stripOuterQuotes(raw)
  if (!quote) return null
  const start = match.index! + match[0].lastIndexOf(raw)
  return { quote, attribution: text.slice(0, start) + text.slice(start + raw.length) }
}

function isDecisionRestStatusOnly(rest: string): boolean {
  const meaningfulLines = rest
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^(?:At|Operation):\s*/i.test(l))
    .map(l => l.replace(/^(?:Status|Reason|Answer|Decision|Chosen option|Option|Choice|Owner words):\s*/i, '').trim())
    .filter(Boolean)
  return meaningfulLines.length > 0 && meaningfulLines.every(l => isStatusOnlyRelayedStatement(l))
}

const RAW_ACCOUNT_ID_RE =
  /^(?:\d+:[0-9a-z-]+|(?:accountid|account|acct|usr|uid|qm|ug|ari):[0-9a-z._:-]+|(?:accountid|account|acct|user|usr|uid)[_-](?=[0-9a-z_-]*\d)[0-9a-z_-]{4,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d{3,})$/i

const GENERIC_NON_RECORDER_RE =
  /^(?:owner(?:-chatgpt)?|the\s+owner|chat|in\s+chat|email|phone|call|meeting|slack|zoom|teams|whatsapp|sms|coordinator|the\s+coordinator|unknown|someone(?:\s+else)?|later\s+comment|a\s+mate|mate|worker|D\d+|\d{4}-\d{2}-\d{2}.*)$/i

export function isRawAccountId(value: string | null | undefined): boolean {
  const v = value?.trim() ?? ''
  if (!v) return false
  return RAW_ACCOUNT_ID_RE.test(v) || /^[UW][A-Z0-9]{7,}$/.test(v)
}

export function sanitizeRecorderName(
  value: string | null | undefined,
  fallback = 'a mate',
): string {
  const trimmed = value?.trim() ?? ''
  if (!trimmed || isRawAccountId(trimmed)) return fallback
  return trimmed
}

function isUsableMateName(
  candidate: string | null | undefined,
  ownerName?: string | null,
): string | null {
  const cleaned = candidate?.replace(/\s+/g, ' ').trim() ?? ''
  if (!cleaned || cleaned.length > 60) return null
  if (isRawAccountId(cleaned) || GENERIC_NON_RECORDER_RE.test(cleaned)) return null
  const customOwner = ownerName?.trim().toLowerCase()
  if (customOwner && cleaned.toLowerCase() === customOwner) return null
  return cleaned
}

function extractMateNameFromCommentText(
  body: string,
  ownerName?: string | null,
): string | null {
  const unquoted = stripQuotedSpans(body, findQuotedSpans(body))
  const byLine = unquoted.match(/^(?:Recorded|Relayed|Noted|Submitted|Written|Posted)\s+by\s+(?<name>[^:\n]+?)\s*:/im)?.groups?.name
  const fromByLine = isUsableMateName(byLine, ownerName)
  if (fromByLine) return fromByLine

  const inParens = unquoted.match(/\(\s*(?:recorded|relayed|noted|submitted|written|posted)\s+by\s+(?<name>[^)\n,:;]+)\)/i)?.groups?.name
  const fromParens = isUsableMateName(inParens, ownerName)
  if (fromParens) return fromParens

  const labelLine = unquoted.match(/^\s*(?:Mate|Recorder|Written\s+by|Posted\s+by|Recorded\s+by|Relayed\s+by|Noted\s+by)\s*:\s*(?<name>[^\n]+)$/im)?.groups?.name
  const fromLabelLine = isUsableMateName(labelLine, ownerName)
  if (fromLabelLine) return fromLabelLine

  const actorVerb = unquoted.match(/^\s*(?<name>[A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*)?)\s+(?:noted|recorded|relayed|wrote|reported)\s*:/m)?.groups?.name
  const fromActorVerb = isUsableMateName(actorVerb, ownerName)
  if (fromActorVerb) return fromActorVerb

  const signature = unquoted.match(/(?:^|\n)\s*(?:—|--)\s*(?<name>[A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*)?)\s*$/)?.groups?.name
  const fromSignature = isUsableMateName(signature, ownerName)
  if (fromSignature) return fromSignature

  return null
}

function resolveTrustedRecorder(
  viaActor: string | null,
  authorId: string | undefined,
  body?: string,
  ownerName?: string | null,
): string | null {
  const trimmedVia = viaActor?.trim() ?? ''
  const trimmedAuthor = authorId?.trim() ?? ''
  if (!trimmedVia && !trimmedAuthor) return null
  if (trimmedVia && !isRawAccountId(trimmedVia)) return trimmedVia
  if (trimmedAuthor && !isRawAccountId(trimmedAuthor)) return trimmedAuthor
  if (body) return extractMateNameFromCommentText(body, ownerName) ?? 'a mate'
  return 'a mate'
}

export interface ExtractRelayedOptions {
  ownerName?: string | null
  cardKey?: string | null
}

function decisionRefPattern(decision: string): RegExp {
  return new RegExp(`(?:\\b([A-Z][A-Z0-9_]*-[1-9]\\d*)\\s+(?:decision\\s+)?)?\\b(${decision})\\b(?:\\s+(?:on|of|for)\\s+([A-Z][A-Z0-9_]*-[1-9]\\d*)\\b)?`, 'gi')
}

function decisionCardQualifier(match: RegExpExecArray): string | null {
  return [match[1], match[3]].find(card => card && card === card.toUpperCase()) ?? null
}

function extractDecisionRefFromText(text: string): { decisionCard: string | null; decisionId: string | null } {
  let bareId: string | null = null
  for (const match of text.matchAll(decisionRefPattern('D[1-9]\\d*'))) {
    const decisionId = match[2]!.toUpperCase()
    const decisionCard = decisionCardQualifier(match)
    if (decisionCard) return { decisionCard, decisionId }
    bareId ??= decisionId
  }
  return { decisionCard: null, decisionId: bareId }
}

function resolveDecisionCard(explicitCard: string | null | undefined, contextCardKey?: string | null): string {
  return explicitCard?.trim().toUpperCase() || contextCardKey?.trim().toUpperCase() || '__CURRENT__'
}

function textNamesDecisionOnCard(
  text: string,
  decisionId: string,
  recordCard: string,
  defaultCard: string,
): boolean | null {
  const re = decisionRefPattern(escapeRegExp(decisionId))
  let namedElsewhere = false
  for (const match of text.matchAll(re)) {
    const matchedCard = decisionCardQualifier(match) ?? defaultCard
    if (matchedCard === recordCard) return true
    namedElsewhere = true
  }
  return namedElsewhere ? false : null
}

/**
 * Extract owner answers quoted or recorded through someone else on the card
 * (only from a comment with a Tin Star receipt line naming its writer, or a
 * comment whose author the card data names). Records that only say "answered",
 * "withdrawn", or "settled" by somebody else are excluded.
 */
export function extractRelayedOwnerAnswers(
  comments: RawWorkComment[],
  options: ExtractRelayedOptions = {},
): RelayedOwnerAnswer[] {
  const ownerAlt = buildOwnerNameAlternation(options.ownerName)
  const rawRecords: RelayedOwnerAnswer[] = []
  const orderedComments = normalizeCommentsChronological(comments)
  const ownerDecisionRecords = extractRecordedOwnerDecisions(orderedComments)

  for (const comment of orderedComments) {
    const body = comment.body?.trim()
    if (!body || isTestIdentityNote(body)) continue

    const receipt = ownerReceipt(body)
    if (receipt && classifyOwnerSource(receipt.actor, body) === 'owner-chatgpt') {
      continue
    }

    const decision = ANSWER_DECISION_RE.exec(body)
    if (decision) {
      const actor = (decision.groups?.actor ?? '').trim()
      if (classifyOwnerSource(actor, body) === 'owner-chatgpt') continue
      const recorder = resolveTrustedRecorder(actor, comment.author_id, body, options.ownerName)
      if (!recorder) continue
      const rest = decision.groups?.rest ?? ''
      const decisionId = decision.groups?.decisionId?.trim().toUpperCase() || null
      const inline = extractInlineQuoteFromText(rest)
      const { decisionCard } = extractDecisionRefFromText((inline?.attribution ?? rest).split(/\r?\n/, 1)[0] ?? '')
      const inlineQuote = inline?.quote
      if (inlineQuote && isStatusOnlyRelayedStatement(inlineQuote)) continue
      if (!inlineQuote && isDecisionRestStatusOnly(rest)) {
        if (decisionId && /\bwithdrawn?\b/i.test(rest)) {
          rawRecords.push({
            comment_id: comment.id,
            date: comment.created_at,
            comment_date: comment.created_at,
            recorder,
            raw_quote: '',
            decision_id: decisionId,
            decision_card: decisionCard,
            source_kind: 'answer_decision',
            withdrawn: true,
            raw_note: firstMeaningfulLine(rest),
          })
        }
        continue
      }
      const optionMatch = rest.match(/^(?:Chosen option|Option|Choice|Decision):\s*(.+)$/im)?.[1]?.trim() ?? null
      const hasBodyContent = Boolean(inlineQuote || optionMatch || rest.split(/\r?\n/).some(l => l.trim() && !/^(?:At|Operation):\s*/i.test(l.trim())))
      if (!hasBodyContent) continue
      rawRecords.push({
        comment_id: comment.id,
        date: inline ? extractDateFromSentence(inline.attribution, comment.created_at) : comment.created_at,
        comment_date: comment.created_at,
        recorder,
        raw_quote: inlineQuote ?? '',
        decision_id: decisionId,
        decision_card: decisionCard,
        chosen_option: optionMatch,
        source_kind: 'answer_decision',
        raw_note: firstMeaningfulLine(rest),
      })
      continue
    }

    const viaHeader = RELAYED_VIA_HEADER_RE.exec(body)
    const viaActor = viaHeader?.groups?.actor?.trim() ?? null
    if (viaActor && classifyOwnerSource(viaActor, body) === 'owner-chatgpt') {
      continue
    }

    const recorder = resolveTrustedRecorder(viaActor, comment.author_id, body, options.ownerName)
    if (!recorder) continue

    const bodyWithoutHeader = viaHeader?.groups?.rest?.trim() || body
    const lines = splitQuoteAwareLines(bodyWithoutHeader)
    let foundAnyInComment = false

    for (const line of lines) {
      const lineSpans = findQuotedSpans(line)
      if (lineSpans.length === 0) {
        const inline = extractInlineQuoteFromText(line)
        if (inline && !hasNegativeOwnerSentenceGuard(inline.attribution, ownerAlt)) {
          const { quote: inlineQuote, attribution } = inline
          if (!isStatusOnlyRelayedStatement(inlineQuote)) {
            const decRef = extractDecisionRefFromText(attribution)
            rawRecords.push({
              comment_id: comment.id,
              date: extractDateFromSentence(attribution, comment.created_at),
              comment_date: comment.created_at,
              recorder,
              raw_quote: inlineQuote,
              raw_note: line,
              decision_id: decRef.decisionId,
              decision_card: decRef.decisionCard,
              source_kind: 'comment',
            })
            foundAnyInComment = true
          }
          continue
        }
      }

      const sentences = splitQuoteAwareSentences(line)
      for (const sentence of sentences) {
        const spans = findQuotedSpans(sentence)
        const outside = stripQuotedSpans(sentence, spans)

        // 1. Check quoted spans in quotation marks in the same sentence as the owner
        if (spans.length > 0 && !hasNegativeOwnerSentenceGuard(outside, ownerAlt)) {
          let matchedSpan = false
          for (const span of spans) {
            if (!isAttributedOwnerQuoteSpan(sentence, span, ownerAlt)) continue
            const decRef = extractDecisionRefFromText(outside)
            rawRecords.push({
              comment_id: comment.id,
              date: extractDateFromSentence(outside, comment.created_at),
              comment_date: comment.created_at,
              recorder,
              raw_quote: span.quote,
              raw_note: sentence,
              decision_id: decRef.decisionId,
              decision_card: decRef.decisionCard,
              source_kind: 'comment',
            })
            matchedSpan = true
            foundAnyInComment = true
          }
          if (matchedSpan) continue
        }

        // 2. Pointing notes (`D7 answered: laptop panel`, `D3 = A`, `D1 settled by coordinator as B`, `D6 withdrawn: ...`)
        if (isStatusOnlyRelayedStatement(sentence)) continue
        const withdrawnMatch = POINTING_WITHDRAWN_RE.exec(sentence)
        if (withdrawnMatch) {
          rawRecords.push({
            comment_id: comment.id,
            date: comment.created_at,
            comment_date: comment.created_at,
            recorder,
            raw_quote: '',
            decision_id: withdrawnMatch.groups!.decisionId!.toUpperCase(),
            source_kind: 'comment',
            withdrawn: true,
            raw_note: sentence,
          })
          foundAnyInComment = true
          continue
        }
        const pointingMatch = POINTING_NOTE_RE.exec(sentence)
        if (pointingMatch) {
          rawRecords.push({
            comment_id: comment.id,
            date: comment.created_at,
            comment_date: comment.created_at,
            recorder,
            raw_quote: '',
            decision_id: pointingMatch.groups!.decisionId!.toUpperCase(),
            chosen_option: pointingMatch.groups!.opt!.trim(),
            source_kind: 'comment',
            raw_note: sentence,
          })
          foundAnyInComment = true
          continue
        }

        if (RELAYED_UNQUOTED_CLAIM_RE.test(sentence)) {
          rawRecords.push({
            comment_id: comment.id,
            date: comment.created_at,
            comment_date: comment.created_at,
            recorder,
            raw_quote: '',
            source_kind: 'comment',
            raw_note: sentence,
          })
          foundAnyInComment = true
        }
      }
    }

    if (!foundAnyInComment && !isStatusOnlyRelayedStatement(bodyWithoutHeader)) {
      const multilineInline = extractInlineQuoteFromText(bodyWithoutHeader)?.quote
      if (multilineInline && !isStatusOnlyRelayedStatement(multilineInline) && !hasNegativeOwnerSentenceGuard(bodyWithoutHeader, ownerAlt)) {
        rawRecords.push({
          comment_id: comment.id,
          date: comment.created_at,
          comment_date: comment.created_at,
          recorder,
          raw_quote: multilineInline,
          source_kind: 'comment',
        })
      }
    }
  }

  // Point 3 resolution (scoped by card + decision_id):
  // - If a pointing/unquoted note shares a (card, decision_id) with a quoted record on the card, use that quote (drop the unquoted pointing note).
  // - If a (card, decision_id) is withdrawn or overtaken by a later record for the same (card, decision_id), mark it so it never becomes a question.
  const scopedKey = (card: string | null | undefined, decId: string | null | undefined): string | null => {
    if (!decId) return null
    return `${resolveDecisionCard(card, options.cardKey)}::${decId.toUpperCase()}`
  }
  const currentCardNorm = resolveDecisionCard(null, options.cardKey)
  const quotedDecisionIds = new Set<string>([
    ...ownerDecisionRecords.map(d => `${currentCardNorm}::${d.number.toUpperCase()}`),
    ...rawRecords
      .filter(r => r.raw_quote.trim().length > 0 && r.decision_id)
      .map(r => scopedKey(r.decision_card, r.decision_id)!),
  ])
  const withdrawnDecisionIds = new Set<string>(
    rawRecords
      .filter(r => r.withdrawn && r.decision_id)
      .map(r => scopedKey(r.decision_card, r.decision_id)!),
  )
  const latestIndexByDecision = new Map<string, number>()
  rawRecords.forEach((rec, idx) => {
    const key = scopedKey(rec.decision_card, rec.decision_id)
    if (key) {
      latestIndexByDecision.set(key, idx)
    }
  })

  const resolved: RelayedOwnerAnswer[] = []
  let quoteIndex = 0
  for (let i = 0; i < rawRecords.length; i++) {
    const rec = rawRecords[i]!
    if (rec.comment_id !== rawRecords[i - 1]?.comment_id) quoteIndex = 0
    const key = scopedKey(rec.decision_card, rec.decision_id)
    if (!rec.raw_quote.trim()) {
      if (key && quotedDecisionIds.has(key)) {
        continue
      }
      const isWithdrawn = Boolean(rec.withdrawn || (key && withdrawnDecisionIds.has(key)))
      const isOvertaken = Boolean(
        key && (
          (latestIndexByDecision.get(key) ?? i) > i
          || ownerDecisionRecords.some(d => `${currentCardNorm}::${d.number.toUpperCase()}` === key)
        ),
      )
      resolved.push({
        ...rec,
        ...(isWithdrawn ? { withdrawn: true } : {}),
        ...(isOvertaken ? { overtaken: true } : {}),
      })
      continue
    }
    if (quoteIndex > 0) rec.quote_index = quoteIndex
    quoteIndex++
    resolved.push(rec)
  }

  return resolved
}

function firstMeaningfulLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^(?:At|Operation):\s*/i.test(l))
  return lines[0] ?? text.trim()
}

function extractContentWords(text: string | null | undefined): Set<string> {
  const words = new Set<string>()
  if (!text) return words
  for (const raw of text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []) {
    if (!DOMAIN_STOP_WORDS.has(raw)) words.add(raw)
  }
  return words
}

function countSharedWords(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0
  for (const w of a) {
    if (b.has(w)) count++
  }
  return count
}

function sharesActionOrCriterion(
  recordQuote: string,
  laterText: string,
  criterionText?: string | null,
): boolean {
  const laterWords = extractContentWords(laterText)
  if (laterWords.size === 0) return false
  const recordWords = extractContentWords(recordQuote)
  const criterionWords = extractContentWords(criterionText)
  if (criterionWords.size > 0) {
    const minSharedRecord = recordWords.size <= 3 ? 1 : 2
    const minSharedCriterion = criterionWords.size <= 3 ? 1 : 2
    if (
      countSharedWords(laterWords, criterionWords) >= minSharedCriterion
      && (recordWords.size === 0 || countSharedWords(laterWords, recordWords) >= 1)
    ) {
      return true
    }
    return countSharedWords(laterWords, recordWords) >= minSharedRecord
  }
  const minShared = recordWords.size <= 3 ? 1 : 2
  return countSharedWords(laterWords, recordWords) >= minShared
}

export interface EvaluateRelayedOptions {
  cardKey?: string | null
  criterionText?: string | null
  ownerName?: string | null
}

/**
 * Keep scanning after a contradiction because a later owner-channel decision
 * can resolve it by replacing the relayed answer.
 */
export function evaluateRelayedOwnerAnswer(
  record: RelayedOwnerAnswer,
  laterComments: RawWorkComment[],
  options: EvaluateRelayedOptions = {},
): RelayedAnswerEvaluation {
  const quote = record.raw_quote?.trim() ?? ''
  if (record.withdrawn || !quote || isStatusOnlyRelayedStatement(quote)) {
    return { status: 'no_quote' }
  }
  if (!formatPlainDay(record.date)) {
    return { status: 'no_date' }
  }

  const recordOrderDate = record.comment_date ?? record.date
  const recordMs = Date.parse(recordOrderDate)
  const ordered = normalizeCommentsChronological(laterComments)
  const sourceIndex = ordered.findIndex(comment => comment.id === record.comment_id)
  const orderedLater = ordered.filter((comment, index) =>
    sourceIndex >= 0 ? index >= sourceIndex : !(Date.parse(comment.created_at) < recordMs),
  )
  let contradiction: RelayedAnswerEvaluation | null = null

  const recordDecisionId = record.decision_id?.trim().toUpperCase() || null
  const recordCard = resolveDecisionCard(record.decision_card, options.cardKey)
  const defaultCard = resolveDecisionCard(null, options.cardKey)
  const normalizedQuote = normalizeComparableText(quote)
  const normalizedOption = normalizeComparableText(record.chosen_option)
  const cardKey = record.decision_card ?? options.cardKey?.trim()
  const cardKeyRe = cardKey ? new RegExp(`\\b${escapeRegExp(cardKey)}\\b`) : null
  const laterNotes: Array<{ date: string | null; recorder: string; text: string }> = []

  const checkStatementAgainstRecord = (params: {
    laterDecisionId: string | null
    laterDecisionCard?: string | null
    laterOption: string | null
    laterText: string
    laterFullText: string
    laterDate: string
    laterRecorder: string
    laterCommentId: string
    isRejectReceipt?: boolean
    isOwnerChannelDecision?: boolean
  }): RelayedAnswerEvaluation | null => {
    const {
      laterDecisionId,
      laterDecisionCard,
      laterOption,
      laterText,
      laterFullText,
      laterDate,
      laterRecorder,
      laterCommentId,
      isRejectReceipt,
      isOwnerChannelDecision,
    } = params
    if (isRejectReceipt) {
      return {
        status: 'contradicted',
        otherText: laterText,
        otherDate: laterDate,
        otherRecorder: laterRecorder,
        otherCommentId: laterCommentId,
      }
    }
    const withdrawOrLimit = CONTRADICT_WITHDRAW_OR_LIMIT_RE.test(laterFullText)
    const laterDecUpper = laterDecisionId?.trim().toUpperCase() || null
    const laterCard = resolveDecisionCard(laterDecisionCard, options.cardKey)

    const sameDecision = recordDecisionId && recordDecisionId === laterDecUpper
    const namesDecision = recordDecisionId
      ? textNamesDecisionOnCard(laterFullText, recordDecisionId, recordCard, defaultCard)
      : null
    if (sameDecision ? recordCard !== laterCard : namesDecision === false) {
      laterNotes.push({ date: formatPlainDay(laterDate) ?? laterDate, recorder: laterRecorder, text: laterText })
      return null
    }
    if (isOwnerChannelDecision && (sameDecision || namesDecision)) {
      return {
        status: 'replaced',
        replacedByDate: formatPlainDay(laterDate) ?? laterDate,
        replacedByNumber: laterDecUpper,
      }
    }
    if (normalizeComparableText(laterText) === normalizedQuote && (!laterOption || !record.chosen_option || normalizeComparableText(laterOption) === normalizedOption)) {
      return null
    }
    if (PURE_AGREEMENT_RE.test(laterText)) {
      return null
    }

    const namesCard = cardKeyRe?.test(laterFullText)
    const namesAction = (recordCard === defaultCard) && sharesActionOrCriterion(quote, laterText, options.criterionText)

    if (sameDecision || (withdrawOrLimit && (namesDecision || (namesCard && (namesAction || !recordDecisionId)) || namesAction))) {
      if (isOwnerChannelDecision) {
        return {
          status: 'replaced',
          replacedByDate: formatPlainDay(laterDate) ?? laterDate,
          replacedByNumber: laterDecUpper,
        }
      }
      return {
        status: 'contradicted',
        otherText: laterText,
        otherDate: laterDate,
        otherRecorder: laterRecorder,
        otherCommentId: laterCommentId,
      }
    }

    // Otherwise not a contradiction; keep in laterNotes so the notes show it next to the record.
    laterNotes.push({
      date: formatPlainDay(laterDate) ?? laterDate,
      recorder: laterRecorder,
      text: laterText,
    })
    return null
  }

  for (const [index, comment] of orderedLater.entries()) {
    const sameComment = sourceIndex >= 0 && index === 0
    if (sameComment && record.source_kind !== 'comment') continue
    const body = comment.body?.trim()
    if (!body) continue

    const decision = ANSWER_DECISION_RE.exec(body)
    if (decision) {
      const rawActor = (decision.groups?.actor ?? '').trim()
      const isOwnerChannelDecision = classifyOwnerSource(rawActor, body) === 'owner-chatgpt'
      const laterActor = resolveTrustedRecorder(rawActor || null, comment.author_id, body, options.ownerName) ?? 'a mate'
      const laterDecisionId = decision.groups?.decisionId?.trim().toUpperCase() || null
      const rest = decision.groups?.rest ?? ''
      const inline = extractInlineQuoteFromText(rest)
      const laterHeaderRef = extractDecisionRefFromText((inline?.attribution ?? rest).split(/\r?\n/, 1)[0] ?? '')
      const laterOption = rest.match(/^(?:Chosen option|Option|Choice|Decision):\s*(.+)$/im)?.[1]?.trim() ?? null
      const otherText = inline?.quote ?? laterOption ?? firstMeaningfulLine(rest)
      const hit = checkStatementAgainstRecord({
        laterDecisionId,
        laterDecisionCard: laterHeaderRef.decisionCard,
        laterOption,
        laterText: otherText,
        laterFullText: rest,
        laterDate: comment.created_at,
        laterRecorder: laterActor,
        laterCommentId: comment.id,
        isOwnerChannelDecision,
      })
      if (hit?.status === 'replaced') return hit
      contradiction ??= hit
      continue
    }

    const receipt = ownerReceipt(body)
    if (receipt && classifyOwnerSource(receipt.actor, body) === 'owner-chatgpt') {
      const action = receipt.action
      const reason = fieldLines(receipt.rest).reason ?? body.split('\n')[0]?.trim() ?? action
      if (/^Reject Review$/i.test(action) || CONTRADICT_WITHDRAW_OR_LIMIT_RE.test(reason)) {
        const hit = checkStatementAgainstRecord({
          laterDecisionId: null,
          laterOption: null,
          laterText: reason,
          laterFullText: reason,
          laterDate: comment.created_at,
          laterRecorder: sanitizeRecorderName(receipt.actor),
          laterCommentId: comment.id,
          isRejectReceipt: /^Reject Review$/i.test(action),
        })
        contradiction ??= hit
      }
      continue
    }

    const viaHeader = RELAYED_VIA_HEADER_RE.exec(body)
    const viaActor = viaHeader?.groups?.actor?.trim() ?? ''
    const isOwnerChannel = classifyOwnerSource(viaActor || comment.author_id || '', body) === 'owner-chatgpt'
      || isOwnerAuthoredComment(body)

    const extractedFromLater = extractRelayedOwnerAnswers([comment], {
      ownerName: options.ownerName,
      cardKey: options.cardKey,
    }).filter(item => item.raw_quote.trim().length > 0)

    if (sameComment || extractedFromLater.length > 0) {
      const start = sameComment ? (record.quote_index ?? 0) + 1 : 0
      for (const laterRec of extractedFromLater.slice(start)) {
        const hit = checkStatementAgainstRecord({
          laterDecisionId: laterRec.decision_id ?? null,
          laterDecisionCard: laterRec.decision_card ?? null,
          laterOption: laterRec.chosen_option ?? null,
          laterText: laterRec.raw_quote,
          laterFullText: laterRec.raw_note ?? laterRec.raw_quote,
          laterDate: laterRec.date || comment.created_at,
          laterRecorder: laterRec.recorder,
          laterCommentId: comment.id,
        })
        contradiction ??= hit
      }
      if (sameComment || contradiction) continue
    }

    if (isOwnerChannel && extractedFromLater.length === 0) {
      const otherText = body.replace(/^Owner(?:\s+words)?:\s*/i, '').split('\n')[0]?.trim() ?? body
      const hit = checkStatementAgainstRecord({
        laterDecisionId: null,
        laterOption: null,
        laterText: otherText,
        laterFullText: body,
        laterDate: comment.created_at,
        laterRecorder: resolveTrustedRecorder(viaActor || null, comment.author_id, body, options.ownerName) ?? 'a mate',
        laterCommentId: comment.id,
      })
      contradiction ??= hit
      continue
    }

    // Explicit non-owner withdrawal naming this decision on the same card in the same sentence/line
    const withdrawnLine = recordDecisionId
      ? splitQuoteAwareSentences(body).find(
          s => textNamesDecisionOnCard(s, recordDecisionId, recordCard, defaultCard)
            && /\b(?:withdraw(?:n|s|ing)?|retract(?:ed|s|ing)?|cancelled|revoked|supersed(?:e|ed|es|ing))\b/i.test(s),
        )
      : undefined
    if (withdrawnLine) {
      contradiction ??= {
        status: 'contradicted',
        otherText: withdrawnLine,
        otherDate: comment.created_at,
        otherRecorder: resolveTrustedRecorder(viaActor || null, comment.author_id, body, options.ownerName) ?? 'a mate',
        otherCommentId: comment.id,
      }
    }
  }

  if (contradiction) return contradiction
  return laterNotes.length > 0 ? { status: 'counts', laterNotes } : { status: 'counts' }
}

/**
 * Scan comments strictly newer than `proofTimestampIso` for later blockers, holds,
 * regressions, withdrawn claims, owner comments, or same-worker narrowing notes.
 * Same-worker comments that only correct/narrow what was tested are surfaced with
 * `cancels_recommendation: false` so they are shown to the model without
 * cancelling by themselves.
 */
export function assessLaterComments(
  comments: RawWorkComment[],
  proofTimestampIso: string | null,
  flagged = false,
  submitterAuthorId?: string | null,
) {
  let proofReview: { reason: string; question: string } | undefined
  const proofMs = proofTimestampIso ? Date.parse(proofTimestampIso) : -Infinity
  const findings: ConflictingCommentFinding[] = []

  const sorted = [...comments].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
  const latestSubmission = [...sorted]
    .reverse()
    .find(c => SUBMIT_REVIEW_RE.test((c.body ?? '').trim()))
  const effectiveSubmitterAuthorId = submitterAuthorId ?? latestSubmission?.author_id ?? null

  for (const comment of sorted) {
    const body = (comment.body ?? '').trim()
    if (!body) continue
    const createdMs = Date.parse(comment.created_at)
    if (Number.isFinite(proofMs) && Number.isFinite(createdMs) && createdMs <= proofMs) {
      continue
    }
    // Ignore ordinary owner acceptance receipts or plain status relays without conflict words.
    if (/^(Accept Review|Accept Final)\s+via Tin Star/i.test(body)) continue
    if (/^Accepted on the review page\./.test(body)) continue
    if (/^Submit for Review\s+via Tin Star/i.test(body)) continue

    const receipt = ATTACHMENT_RECEIPT_RE.exec(body)
    const caption = receipt ? body.slice(receipt[0].length).replace(/\b(?:cancelled|withdrawn)\s+(?:tabs?|entries|items?)\b/gi, '') : ''
    // A cancelled item in a screenshot describes the evidence. A withdrawal of
    // the proof itself, or a separate fault in the comment, still cancels.
    const invalidProof = /\b(?:proof|evidence|claim|sign[- ]?off)\b[^.!?\n]*\b(?:invalid|cancelled|withdrawn|retracted)\b/i.test(caption)
      || /\b(?:invalid|cancel(?:led|ling)?|withdraw(?:n|ing)?|retract(?:ed|ing)?)\b[^.!?\n]*\b(?:proof|evidence|claim|sign[- ]?off)\b/i.test(caption)
    const statement = (receipt ? caption.replace(/\b(?:cancelled|withdrawn)\b/gi, '') : body)
      .replace(REGRESSION_CHECK_RE, '')
      .replace(CLOSED_QUESTION_RE, '$1')
    const alwaysMatch = invalidProof ? { label: 'withdrawn claim' }
      : ALWAYS_CANCEL_CONFLICT_PATTERNS.find(pattern => pattern.re.test(statement))
    // Removing a false hold must never promote an old proof into an accept.
    if (!alwaysMatch && statement !== body && hasReviewConflict(body)) {
      proofReview ??= {
        reason: 'Review the evidence against later comment ' + comment.id + ' before accepting.',
        question: 'Review the evidence against the later comment before accepting.',
      }
    }
    const narrowingMatch = NARROWING_OR_CORRECTION_PATTERNS.find(pattern => pattern.re.test(statement))
    const decision = body.match(ANSWER_DECISION_RE)
    const recordedDecision = decision && classifyOwnerSource(decision.groups?.actor ?? '', body) === 'owner-chatgpt'
    const ownerAuthored = recordedDecision || isOwnerAuthoredComment(body)

    if (!alwaysMatch && !narrowingMatch && !(ownerAuthored && /\b(?:hold|reject|wait|question|concern|issue|stop)\b/i.test(body))) {
      continue
    }

    const explicitHold = /\b(?:hold|reject|wait|stop)\b/i.test(body)
    const differentWorker = Boolean(effectiveSubmitterAuthorId && comment.author_id && comment.author_id !== effectiveSubmitterAuthorId)
    const cancelsRecommendation = Boolean(alwaysMatch)
      || (recordedDecision ? explicitHold : ownerAuthored || differentWorker)
    const label = alwaysMatch?.label
      ?? (ownerAuthored ? 'owner comment' : narrowingMatch?.label ?? 'later note')
    const firstLine = body.split('\n')[0]?.trim() ?? label

    findings.push({
      comment_id: comment.id,
      created_at: comment.created_at,
      summary: `${label}: ${firstLine.slice(0, 220)}`,
      cancels_recommendation: cancelsRecommendation,
    })
  }

  if (flagged && !findings.some(f => f.cancels_recommendation)) {
    findings.push({
      comment_id: 'card-flag',
      created_at: new Date().toISOString(),
      summary: 'Card carries an active Jira Flag / hold',
      cancels_recommendation: true,
    })
  }

  return { findings, proofReview }
}

export function detectConflictingComments(...args: Parameters<typeof assessLaterComments>): ConflictingCommentFinding[] {
  return assessLaterComments(...args).findings
}

function parsePlanCriteriaFromContract(record: RawWorkCardRecord): PlanCriterion[] {
  const plan = record.implementation_contract?.verification_plan
  if (!plan || typeof plan !== 'object') return []
  const criteria = (plan as { criteria?: unknown }).criteria
  if (!Array.isArray(criteria)) return []
  return criteria
    .filter((item): item is PlanCriterion => !!item && typeof item === 'object' && typeof (item as PlanCriterion).criterion_id === 'string')
}

function isContractNewerThanDecision(record: RawWorkCardRecord, decisionMs: number): boolean {
  const contract = record.implementation_contract
  if (!contract || !Number.isFinite(decisionMs)) return false
  const candidateTimestamps: Array<string | null | undefined> = [
    contract.created_at,
    contract.approved_at,
    contract.updated_at,
    contract.manifest?.created_at,
    contract.manifest?.approved_at,
    contract.manifest?.updated_at,
    ...Object.values(contract.criterion_changed_at ?? {}),
  ]
  for (const ts of candidateTimestamps) {
    if (!ts) continue
    const parsed = Date.parse(ts)
    if (Number.isFinite(parsed) && parsed > decisionMs) return true
  }
  return false
}

export function normalizeCommentsChronological(comments: RawWorkComment[] | undefined): RawWorkComment[] {
  if (!Array.isArray(comments)) return []
  return [...comments].sort((a, b) => {
    const ta = Date.parse(a.created_at)
    const tb = Date.parse(b.created_at)
    if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb
    return Number(a.id) - Number(b.id)
  })
}

function previousReviewExitTime(changelog: RawStatusChange[] | undefined, beforeMs: number): number {
  if (!Array.isArray(changelog)) return -Infinity
  let entryMs = -Infinity
  for (const change of changelog) {
    if (change.field !== 'status' || change.to !== 'Ready for Review' || change.from === change.to) continue
    const ts = Date.parse(change.created_at)
    if (ts < beforeMs) entryMs = Math.max(entryMs, ts)
  }
  let exitMs = -Infinity
  for (const change of changelog) {
    if (change.field !== 'status') continue
    if (change.from === 'Ready for Review' && change.to !== 'Ready for Review') {
      const ts = Date.parse(change.created_at)
      if (Number.isFinite(ts) && ts < entryMs) exitMs = Math.max(exitMs, ts)
    }
  }
  return exitMs
}

export interface ReconstructOptions {
  teachingKeys?: ReadonlySet<string>
  allowedProjects?: ReadonlySet<string>
  includeOpenEpisode?: boolean
  /**
   * Also reconstruct review-equivalent episodes from explicit owner decision
   * answers (`Answer Decision ... via Tin Star (owner-chatgpt)`) when their
   * owner words clearly accept, waive, hold, or reject a deliverable. Preserves
   * `ownerSource: 'owner-decision'` separately from review receipts.
   */
  includeExplicitOwnerDecisions?: boolean
}

/**
 * Reconstruct review episodes from read-only Jira card history using strictly
 * as-of inputs prior to each owner decision (zero hindsight leakage).
 */
export function reconstructReviewEpisodes(
  record: RawWorkCardRecord,
  options: ReconstructOptions = {},
): ReviewEpisode[] {
  const cardKey = inferCardKey(record)
  const cardTitle = record.card.name?.trim() || cardKey
  const sourceUrl = record.card.url || null
  const productScope = inferProductScope(record)
  const allowedProjects = options.allowedProjects ?? cardProjects(options.teachingKeys ?? [])
  const isTeachingCase = options.teachingKeys?.has(cardKey) ?? false
  const syntheticCheck = isSyntheticOrFixture(record)
  const comments = normalizeCommentsChronological(record.comments)
  const contractIncomplete = record.implementation_contract?.next_offset != null
  const contractText = record.implementation_contract?.chunks?.map(c => c.text).join('') ?? null
  const verificationPlan = parsePlanCriteriaFromContract(record)
  const labels = Array.isArray(record.card.labels) ? record.card.labels : []

  if (syntheticCheck.excluded) {
    return [{
      episodeId: `${cardKey}:excluded-fixture`,
      cardId: record.card.id,
      cardKey,
      cardTitle,
      sourceUrl,
      productScope,
      relatedKeys: [],
      episodeDate: (record.card.last_edited_time ?? new Date(0).toISOString()).slice(0, 10),
      reconstructable: false,
      unreconstructableReason: syntheticCheck.reason,
      excluded: true,
      exclusionReason: syntheticCheck.reason,
      isTeachingCase,
      asOfInput: {
        cardKey,
        cardOwner: record.card.owner ?? null,
        cardTitle,
        productScope,
        labels,
        description: record.card.description ?? '',
        contractText,
        contractIncomplete,
        verificationPlan,
        commentsComplete: record.more_comments !== true,
        priorComments: [],
        linkedUrls: [],
        buildRevision: null,
        submittedAt: null,
        submittedBy: null,
        submissionReason: null,
        submissionEvidence: null,
        asOfTime: record.card.last_edited_time ?? new Date(0).toISOString(),
      },
      groundTruth: null,
      postDecisionComments: [],
      markers: detectScopeMarkers(comments, record.card.description, record.card.flagged),
    }]
  }

  const episodes: ReviewEpisode[] = []
  const decisionEvents: Array<{
    comment: RawWorkComment
    action: EpisodeOwnerAction
    actor: string
    ownerSource: OwnerProvenanceSource
    reason: string | null
    evidence: string | null
  }> = []

  for (const comment of comments) {
    const body = comment.body ?? ''
    const match = ownerReceipt(body)
    if (!match || isTestIdentityNote(body)) continue
    const rawAction = match.action
    const actor = match.actor
    const fields = fieldLines(match.rest)
    const ownerSource = classifyOwnerSource(actor, body)
    const routingMove = isRoutingOnlyMove(rawAction, actor, fields.reason)
    const action: EpisodeOwnerAction = routingMove ? 'Routing Move' : rawAction
    decisionEvents.push({
      comment,
      action,
      actor,
      ownerSource,
      reason: fields.reason,
      evidence: fields.evidence,
    })
  }

  if (options.includeExplicitOwnerDecisions && decisionEvents.length === 0) {
    for (const comment of comments) {
      const body = comment.body ?? ''
      const match = body.match(ANSWER_DECISION_RE)
      if (!match) continue
      const actor = (match.groups?.actor ?? '').trim()
      if (classifyOwnerSource(actor, body) !== 'owner-chatgpt') continue
      const ownerWords = body.match(/^Owner words:\s*(.+)$/m)?.[1]?.trim() ?? ''
      if (!ownerWords) continue
      if (/\b(?:accept(?:s)?\s+(?:the\s+)?(?:fix|existing|dev|monthly|current)|close\s+(?:the\s+card|[a-z]+-\d+)|owner approves\s+[a-z]\.\s+accept)/i.test(ownerWords)) {
        decisionEvents.push({
          comment,
          action: /\bclose\b/i.test(ownerWords) ? 'Accept Final' : 'Accept Review',
          actor,
          ownerSource: 'owner-decision',
          reason: ownerWords,
          evidence: null,
        })
      } else if (/\b(?:does not authorize|hold\b|reject|rerun before|return\b)/i.test(ownerWords)) {
        decisionEvents.push({
          comment,
          action: 'Reject Review',
          actor,
          ownerSource: 'owner-decision',
          reason: ownerWords,
          evidence: null,
        })
      }
    }
  }

  for (const [index, event] of decisionEvents.entries()) {
    const decisionMs = Date.parse(event.comment.created_at)
    const prevDecisionMs = index > 0 ? Date.parse(decisionEvents[index - 1]!.comment.created_at) : -Infinity
    const changelogExitMs = previousReviewExitTime(record.changelog, decisionMs)
    const windowStartMs = Math.max(prevDecisionMs, changelogExitMs)

    const priorComments = comments.filter(c => {
      const ts = Date.parse(c.created_at)
      return Number.isFinite(ts) && ts < decisionMs && ts > windowStartMs
    })
    const postDecisionComments = comments.filter(c => {
      const ts = Date.parse(c.created_at)
      return !Number.isFinite(ts) || ts >= decisionMs
    })

    const submission = [...priorComments]
      .reverse()
      .map(c => ({ comment: c, match: (c.body ?? '').match(SUBMIT_REVIEW_RE) }))
      .find(item => item.match)
    const subFields = submission ? fieldLines(submission.match?.[2]) : { reason: null, evidence: null }

    const exclusionReason = event.action === 'Routing Move'
      ? `Routing move excluded from review decisions (${event.comment.id})`
      : event.ownerSource !== 'owner-chatgpt' && event.ownerSource !== 'owner-decision' && event.ownerSource !== 'owner-comment'
        ? `Non-owner action (${event.actor}) excluded from owner-receipt ground truth`
        : null

    const excluded = exclusionReason !== null
    let reconstructable = !excluded
    let unreconstructableReason: string | null = exclusionReason
    if (reconstructable && record.more_comments && priorComments.length === 0) {
      reconstructable = false
      unreconstructableReason = 'Paginated comment window truncated prior submission/evidence context'
    } else if (reconstructable && priorComments.length === 0 && !record.card.description && !contractText) {
      reconstructable = false
      unreconstructableReason = 'No pre-decision submission, contract, or description available as of decision time'
    }

    const contractAllowed = !isContractNewerThanDecision(record, decisionMs)
    const episodeContractText = contractAllowed ? contractText : null
    const episodeVerificationPlan = contractAllowed ? verificationPlan : []
    const asOfTexts = [record.card.description, episodeContractText, ...priorComments.map(c => c.body)]
    const markers = detectScopeMarkers(priorComments, record.card.description, false)

    episodes.push({
      episodeId: `${cardKey}:${event.comment.id}`,
      cardId: record.card.id,
      cardKey,
      cardTitle,
      sourceUrl,
      productScope,
      relatedKeys: extractRelatedKeys(cardKey, [
        ...asOfTexts,
        ...(record.card.links ?? []).map(l => l.target_key),
      ], allowedProjects),
      episodeDate: event.comment.created_at.slice(0, 10),
      reconstructable,
      unreconstructableReason,
      excluded,
      exclusionReason,
      isTeachingCase,
      asOfInput: {
        cardKey,
        cardOwner: record.card.owner ?? null,
        cardTitle,
        productScope,
        labels,
        description: record.card.description ?? '',
        contractText: episodeContractText,
        contractIncomplete: contractAllowed && contractIncomplete,
        verificationPlan: episodeVerificationPlan,
        commentsComplete: record.more_comments !== true,
        priorComments,
        linkedUrls: extractUrls(asOfTexts),
        buildRevision: contractAllowed ? (record.implementation_contract?.manifest?.revision_id ?? null) : null,
        submittedAt: submission?.comment.created_at ?? null,
        submittedBy: submission?.match?.[1]?.trim() ?? null,
        submissionReason: subFields.reason,
        submissionEvidence: subFields.evidence,
        asOfTime: event.comment.created_at,
      },
      groundTruth: {
        action: event.action,
        ownerSource: event.ownerSource,
        commentId: event.comment.id,
        decidedAt: event.comment.created_at,
        reason: event.reason,
        interpretation: classifyInterpretation(
          event.action,
          event.reason,
          priorComments.map(c => c.body ?? '').join('\n'),
        ),
      },
      postDecisionComments,
      markers,
    })
  }

  // Inventory current open review cycle whenever requested (even if prior closed cycles exist).
  if (options.includeOpenEpisode) {
    const lastDecisionMs = decisionEvents.at(-1) ? Date.parse(decisionEvents.at(-1)!.comment.created_at) : -Infinity
    const windowStart = Math.max(lastDecisionMs, previousReviewExitTime(record.changelog, Infinity))
    const windowComments = comments.filter(c => Date.parse(c.created_at) > windowStart)
    if (episodes.length === 0 || windowComments.length > 0 || record.card.status === 'Ready for Review') {
      const submission = [...windowComments]
        .reverse()
        .map(c => ({ comment: c, match: (c.body ?? '').match(SUBMIT_REVIEW_RE) }))
        .find(item => item.match)
      const subFields = submission ? fieldLines(submission.match?.[2]) : { reason: null, evidence: null }
      const asOfTexts = [record.card.description, contractText, ...windowComments.map(c => c.body)]

      episodes.push({
        episodeId: `${cardKey}:open`,
        cardId: record.card.id,
        cardKey,
        cardTitle,
        sourceUrl,
        productScope,
        relatedKeys: extractRelatedKeys(cardKey, [
          ...asOfTexts,
          ...(record.card.links ?? []).map(l => l.target_key),
        ], allowedProjects),
        episodeDate: (submission?.comment.created_at ?? record.card.last_edited_time ?? new Date().toISOString()).slice(0, 10),
        reconstructable: !(record.more_comments && windowComments.length === 0),
        unreconstructableReason: record.more_comments && windowComments.length === 0
          ? 'Comment window truncated before current review cycle'
          : null,
        excluded: false,
        exclusionReason: null,
        isTeachingCase,
        asOfInput: {
          cardKey,
          cardOwner: record.card.owner ?? null,
          cardTitle,
          productScope,
          labels,
          description: record.card.description ?? '',
          contractText,
          contractIncomplete,
          verificationPlan,
          commentsComplete: record.more_comments !== true,
          priorComments: windowComments,
          linkedUrls: extractUrls(asOfTexts),
          buildRevision: record.implementation_contract?.manifest?.revision_id ?? null,
          submittedAt: submission?.comment.created_at ?? null,
          submittedBy: submission?.match?.[1]?.trim() ?? null,
          submissionReason: subFields.reason,
          submissionEvidence: subFields.evidence,
          asOfTime: record.card.last_edited_time ?? new Date().toISOString(),
        },
        groundTruth: null,
        postDecisionComments: [],
        markers: detectScopeMarkers(windowComments, record.card.description, record.card.flagged),
      })
    }
  }

  return episodes
}

export interface OwnerSourceInventoryItem {
  cardKey: string
  commentId: string
  createdAt: string
  kind: 'owner-chatgpt-receipt' | 'owner-decision-answer' | 'firstmate-routing-move'
  action: string
  summary: string
}

/** Inventory explicit owner receipts separately from routing moves and non-owner relays. */
export function inventoryOwnerSources(records: RawWorkCardRecord[]): OwnerSourceInventoryItem[] {
  const items: OwnerSourceInventoryItem[] = []
  for (const record of records) {
    const cardKey = inferCardKey(record)
    for (const comment of normalizeCommentsChronological(record.comments)) {
      const body = comment.body ?? ''
      const receipt = ownerReceipt(body)
      if (receipt) {
        const action = receipt.action
        const actor = receipt.actor
        const fields = fieldLines(receipt.rest)
        if (isRoutingOnlyMove(action, actor, fields.reason)) {
          items.push({
            cardKey,
            commentId: comment.id,
            createdAt: comment.created_at,
            kind: 'firstmate-routing-move',
            action,
            summary: fields.reason ?? 'Routing move',
          })
        } else if (classifyOwnerSource(actor, body) === 'owner-chatgpt') {
          items.push({
            cardKey,
            commentId: comment.id,
            createdAt: comment.created_at,
            kind: 'owner-chatgpt-receipt',
            action,
            summary: fields.reason ?? action,
          })
        }
        continue
      }
      const decision = body.match(ANSWER_DECISION_RE)
      if (decision && classifyOwnerSource(decision.groups?.actor ?? '', body) === 'owner-chatgpt') {
        const fields = fieldLines(decision.groups?.rest)
        items.push({
          cardKey,
          commentId: comment.id,
          createdAt: comment.created_at,
          kind: 'owner-decision-answer',
          action: 'Answer Decision',
          summary: fields.reason ?? body.split('\n')[0] ?? 'Answer Decision',
        })
      }
    }
  }
  return items
}
