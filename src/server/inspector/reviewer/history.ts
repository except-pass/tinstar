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
const SUBMIT_REVIEW_RE = /^Submit for Review\s+via Tin Star\s*\(([^)]+)\)(?:\r?\n([\s\S]*))?$/i
const ANSWER_DECISION_RE = /^Answer Decision\s*(?:\((?<decisionId>[^)]+)\))?\s*via Tin Star\s*\((?<actor>[^)]+)\)(?:\r?\n(?<rest>[\s\S]*))?$/i
const URL_RE = /https?:\/\/[^\s)>"']+/g

const ALWAYS_CANCEL_CONFLICT_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bblocker\b/i, label: 'blocker' },
  { re: /\bprod(?:uction)?\s+hold\b|\bdo\s+not\s+(?:release|deploy|merge|ship)\b/i, label: 'production hold' },
  { re: /\bfailed\s+in\s+prod|\bregression\b|\breverted?\b|\bfailed\s+site\s+lookup\b|\bwould\s+remove\s+every\b|\bnew\s+(?:fault|bug|failure|defect)\b|\bbroken\b|\bdid\s+not\s+pass\b|\bfails\s+(?:in|on|to|check|test)\b/i, label: 'new fault or regression' },
  { re: /\bnot\s+merged\b|\bcancelled\b|\bwithdrawn?\b|\bretract(?:ed|ing)?\b|\bdo\s+not\s+accept\b|\bclaim\s+(?:is\s+)?(?:invalid|false|wrong)\b|\bno\s+longer\s+(?:valid|passing|working)\b/i, label: 'withdrawn claim' },
]

const NARROWING_OR_CORRECTION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bcorrection(?:\s+to)?\b|\bclarif(?:y|ication)\b|\bonly\s+tested\b|\bwhat\s+was\s+tested\b|\bdid\s+not\s+test\b|\blimited\s+to\b|\bnarrows?\b/i, label: 'scope correction' },
  { re: /\bnot\s+verified\b/i, label: 'unverified aspect' },
]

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
    // explicit owner provenance only when the receipt or `Owner words:` confirms owner authorship.
    if (/^(Accept Review|Accept Final|Reject Review)\s+via Tin Star\s*\(owner-chatgpt\)/i.test(body)) {
      return 'owner-chatgpt'
    }
    if (/^Owner words:\s*\S+/m.test(body)) {
      return 'owner-chatgpt'
    }
    return 'unknown'
  }
  if (clean === 'owner' || clean.startsWith('owner:')) {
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

function isOwnerAuthoredComment(body: string): boolean {
  const receipt = body.match(OWNER_RECEIPT_RE)
  if (receipt && classifyOwnerSource(receipt[2]!, body) === 'owner-chatgpt') return true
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
const STATUS_ONLY_RELAYED_RE =
  /^(?:(?:decision\s+)?[a-z]+\d+\s+(?:was\s+|is\s+|marked\s+(?:as\s+)?|recorded\s+(?:as\s+)?)?|(?:owner|it|this)\s+(?:was\s+|is\s+)?|(?:marked|recorded)\s+(?:as\s+)?)?(?:answered|withdrawn|settled)(?:\s+by\s+[^\n.!?]+)?[.!]?$/i
const CONTRADICT_WITHDRAW_OR_LIMIT_RE =
  /\b(?:withdraw(?:n|s|ing)?|retract(?:ed|s|ing)?|cancel(?:led|s|ing)?|revok(?:e|ed|es|ing)|rescind(?:ed|s|ing)?|supersed(?:e|ed|es|ing)|overrid(?:e|es|den|ing)|changed?\s+(?:my\s+|their\s+|the\s+)?mind|no\s+longer|do\s+not\s+(?:accept|waive|skip|use|approve)|don't\s+(?:accept|waive|skip|use|approve)|not\s+(?:waived|approved|accepted)|must\s+still|still\s+(?:need|require[sd]?|must)|only\s+(?:for|on|in|if|when|until)|limited\s+to|limit(?:ed|s)?\s+(?:to|it)|narrow(?:ed|s)?|except\b|unless\b|instead\b|rather\s+than|hold\b|stop\b|reject(?:ed|s)?|disagree|wrong|invalid)\b/i
const PURE_AGREEMENT_RE = /^(?:confirmed|agreed|yes|ok|okay|looks good|same|ack)[.!]?$/i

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

function extractInlineQuoteFromText(text: string): string | null {
  const ownerWords = text.match(/^Owner words:\s*(.+)$/im)?.[1]
  if (ownerWords !== undefined) {
    const stripped = stripOuterQuotes(ownerWords)
    return stripped || null
  }
  const byLine = text.match(RELAYED_BY_LINE_RE)?.groups?.quote
  if (byLine !== undefined) {
    const stripped = stripOuterQuotes(byLine)
    return stripped || null
  }
  const quoteMatch = text.match(RELAYED_OWNER_QUOTE_RE) ?? text.match(RELAYED_OWNER_QUOTED_SPEECH_RE)
  if (quoteMatch?.groups?.quote !== undefined) {
    const stripped = stripOuterQuotes(quoteMatch.groups.quote)
    return stripped || null
  }
  return null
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

function resolveTrustedRecorder(
  viaActor: string | null,
  authorId: string | undefined,
): string | null {
  if (viaActor?.trim()) return viaActor.trim()
  if (authorId?.trim()) return authorId.trim()
  return null
}

/**
 * Extract owner answers quoted or recorded through someone else on the card
 * (only from a comment with a Tin Star receipt line naming its writer, or a
 * comment whose author the card data names). Records that only say "answered",
 * "withdrawn", or "settled" by somebody else are excluded.
 */
export function extractRelayedOwnerAnswers(comments: RawWorkComment[]): RelayedOwnerAnswer[] {
  const relayed: RelayedOwnerAnswer[] = []
  for (const comment of normalizeCommentsChronological(comments)) {
    const body = comment.body?.trim()
    if (!body) continue

    const receipt = OWNER_RECEIPT_RE.exec(body)
    if (receipt && classifyOwnerSource(receipt[2]!, body) === 'owner-chatgpt') {
      continue
    }

    const decision = ANSWER_DECISION_RE.exec(body)
    if (decision) {
      const actor = (decision.groups?.actor ?? '').trim()
      if (classifyOwnerSource(actor, body) === 'owner-chatgpt') continue
      const recorder = resolveTrustedRecorder(actor, comment.author_id)
      if (!recorder) continue
      const rest = decision.groups?.rest ?? ''
      const inlineQuote = extractInlineQuoteFromText(rest)
      if (inlineQuote && isStatusOnlyRelayedStatement(inlineQuote)) continue
      if (!inlineQuote && isDecisionRestStatusOnly(rest)) continue
      const optionMatch = rest.match(/^(?:Chosen option|Option|Choice|Decision):\s*(.+)$/im)?.[1]?.trim() ?? null
      const hasBodyContent = Boolean(inlineQuote || optionMatch || rest.split(/\r?\n/).some(l => l.trim() && !/^(?:At|Operation):\s*/i.test(l.trim())))
      if (!hasBodyContent) continue
      relayed.push({
        comment_id: comment.id,
        date: comment.created_at,
        recorder,
        raw_quote: inlineQuote ?? '',
        decision_id: decision.groups?.decisionId?.trim() || null,
        chosen_option: optionMatch,
        source_kind: 'answer_decision',
      })
      continue
    }

    const viaHeader = RELAYED_VIA_HEADER_RE.exec(body)
    const viaActor = viaHeader?.groups?.actor?.trim() ?? null
    if (viaActor && classifyOwnerSource(viaActor, body) === 'owner-chatgpt') {
      continue
    }

    const recorder = resolveTrustedRecorder(viaActor, comment.author_id)
    if (!recorder) continue

    const inlineQuote = extractInlineQuoteFromText(body)
    if (inlineQuote !== null) {
      if (isStatusOnlyRelayedStatement(inlineQuote)) continue
      relayed.push({
        comment_id: comment.id,
        date: comment.created_at,
        recorder,
        raw_quote: inlineQuote,
        source_kind: 'comment',
      })
      continue
    }

    const bodyWithoutHeader = viaHeader?.groups?.rest?.trim() || body
    if (isStatusOnlyRelayedStatement(bodyWithoutHeader)) continue
    if (RELAYED_UNQUOTED_CLAIM_RE.test(bodyWithoutHeader)) {
      relayed.push({
        comment_id: comment.id,
        date: comment.created_at,
        recorder,
        raw_quote: '',
        source_kind: 'comment',
      })
    }
  }
  return relayed
}

function firstMeaningfulLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^(?:At|Operation):\s*/i.test(l))
  return lines[0] ?? text.trim()
}

/**
 * Single decision point for relayed owner records: evaluates a relayed record
 * against later comments on the card and returns `counts`, `contradicted` (with
 * the other text), `no_quote`, or `no_date`.
 */
export function evaluateRelayedOwnerAnswer(
  record: RelayedOwnerAnswer,
  laterComments: RawWorkComment[],
): RelayedAnswerEvaluation {
  const quote = record.raw_quote?.trim() ?? ''
  if (!quote || isStatusOnlyRelayedStatement(quote)) {
    return { status: 'no_quote' }
  }
  if (!formatPlainDay(record.date)) {
    return { status: 'no_date' }
  }

  const recordMs = Date.parse(record.date)
  const recordNumId = Number(record.comment_id)
  const orderedLater = normalizeCommentsChronological(laterComments).filter(comment => {
    if (comment.id === record.comment_id) return false
    const commentMs = Date.parse(comment.created_at)
    if (Number.isFinite(recordMs) && Number.isFinite(commentMs)) {
      if (commentMs < recordMs) return false
      if (commentMs === recordMs && Number.isFinite(recordNumId) && Number.isFinite(Number(comment.id))) {
        return Number(comment.id) > recordNumId
      }
    }
    return true
  })

  const recordDecisionId = record.decision_id?.trim().toUpperCase() || null
  const normalizedQuote = normalizeComparableText(quote)
  const normalizedOption = normalizeComparableText(record.chosen_option)

  for (const comment of orderedLater) {
    const body = comment.body?.trim()
    if (!body) continue

    const decision = ANSWER_DECISION_RE.exec(body)
    if (decision) {
      const laterActor = (decision.groups?.actor ?? '').trim() || comment.author_id?.trim() || 'later comment'
      const laterDecisionId = decision.groups?.decisionId?.trim().toUpperCase() || null
      const rest = decision.groups?.rest ?? ''
      const laterOption = rest.match(/^(?:Chosen option|Option|Choice|Decision):\s*(.+)$/im)?.[1]?.trim() ?? null
      const laterOwnerWords = rest.match(/^Owner words:\s*(.+)$/im)?.[1]?.trim() ?? null
      const laterQuote = laterOwnerWords ? stripOuterQuotes(laterOwnerWords) : extractInlineQuoteFromText(rest)
      const otherText = laterQuote ?? laterOption ?? firstMeaningfulLine(rest)
      const sameDecision = Boolean(recordDecisionId && laterDecisionId && recordDecisionId === laterDecisionId)
      const distinctDecision = Boolean(recordDecisionId && laterDecisionId && recordDecisionId !== laterDecisionId)

      if (sameDecision) {
        const sameWords = normalizeComparableText(laterQuote ?? otherText) === normalizedQuote
        const sameOption = !record.chosen_option || !laterOption || normalizeComparableText(laterOption) === normalizedOption
        if (!sameWords || !sameOption || CONTRADICT_WITHDRAW_OR_LIMIT_RE.test(rest)) {
          return {
            status: 'contradicted',
            otherText,
            otherDate: comment.created_at,
            otherRecorder: laterActor,
          }
        }
        continue
      }

      if (!distinctDecision) {
        const sameWords = normalizeComparableText(laterQuote ?? otherText) === normalizedQuote
        if (!sameWords || CONTRADICT_WITHDRAW_OR_LIMIT_RE.test(rest)) {
          return {
            status: 'contradicted',
            otherText,
            otherDate: comment.created_at,
            otherRecorder: laterActor,
          }
        }
        continue
      }

      const mentionsRecordDecision = new RegExp(`\\b${recordDecisionId!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(rest)
      if (mentionsRecordDecision && CONTRADICT_WITHDRAW_OR_LIMIT_RE.test(rest)) {
        return {
          status: 'contradicted',
          otherText,
          otherDate: comment.created_at,
          otherRecorder: laterActor,
        }
      }
      continue
    }

    const receipt = OWNER_RECEIPT_RE.exec(body)
    if (receipt && classifyOwnerSource(receipt[2]!, body) === 'owner-chatgpt') {
      const action = receipt[1]!
      const reason = fieldLines(receipt[3]).reason ?? body.split('\n')[0]?.trim() ?? action
      if (/^Reject Review$/i.test(action) || CONTRADICT_WITHDRAW_OR_LIMIT_RE.test(reason)) {
        return {
          status: 'contradicted',
          otherText: reason,
          otherDate: comment.created_at,
          otherRecorder: receipt[2]!.trim(),
        }
      }
      continue
    }

    const viaHeader = RELAYED_VIA_HEADER_RE.exec(body)
    const viaActor = viaHeader?.groups?.actor?.trim() ?? ''
    const isOwnerChannel = classifyOwnerSource(viaActor || comment.author_id || '', body) === 'owner-chatgpt'
      || isOwnerAuthoredComment(body)
    const relayedQuote = extractInlineQuoteFromText(body)

    if (isOwnerChannel || relayedQuote !== null) {
      const otherText = relayedQuote ?? body.replace(/^Owner(?:\s+words)?:\s*/i, '').split('\n')[0]?.trim() ?? body
      const normalizedOther = normalizeComparableText(otherText)
      if (normalizedOther === normalizedQuote || PURE_AGREEMENT_RE.test(otherText)) {
        continue
      }
      return {
        status: 'contradicted',
        otherText,
        otherDate: comment.created_at,
        otherRecorder: viaActor || comment.author_id?.trim() || 'later comment',
      }
    }

    const isDecisionWithdrawal = /\b(?:withdraw(?:n|s|ing)?|retract(?:ed|s|ing)?|cancelled|revoked)\b/i.test(body)
      && (
        (recordDecisionId && new RegExp(`\\b${recordDecisionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(body))
        || /\b(?:owner|decision|waiver|claim|answer)\b/i.test(body)
        || isStatusOnlyRelayedStatement(body)
      )
    if (isDecisionWithdrawal) {
      return {
        status: 'contradicted',
        otherText: firstMeaningfulLine(body),
        otherDate: comment.created_at,
        otherRecorder: viaActor || comment.author_id?.trim() || 'later comment',
      }
    }
  }

  return { status: 'counts' }
}

/**
 * Scan comments strictly newer than `proofTimestampIso` for later blockers, holds,
 * regressions, withdrawn claims, owner comments, or same-worker narrowing notes.
 * Same-worker comments that only correct/narrow what was tested are surfaced with
 * `cancels_recommendation: false` so they are shown to the model without
 * cancelling by themselves.
 */
export function detectConflictingComments(
  comments: RawWorkComment[],
  proofTimestampIso: string | null,
  flagged = false,
  submitterAuthorId?: string | null,
): ConflictingCommentFinding[] {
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
    if (/^Submit for Review\s+via Tin Star/i.test(body)) continue

    const alwaysMatch = ALWAYS_CANCEL_CONFLICT_PATTERNS.find(pattern => pattern.re.test(body))
    const narrowingMatch = NARROWING_OR_CORRECTION_PATTERNS.find(pattern => pattern.re.test(body))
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

  return findings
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
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb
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
        cardTitle,
        productScope,
        labels,
        description: record.card.description ?? '',
        contractText,
        contractIncomplete,
        verificationPlan,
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
    const match = body.match(OWNER_RECEIPT_RE)
    if (!match) continue
    const rawAction = match[1] as 'Accept Review' | 'Accept Final' | 'Reject Review'
    const actor = match[2]!.trim()
    const fields = fieldLines(match[3])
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
        cardTitle,
        productScope,
        labels,
        description: record.card.description ?? '',
        contractText: episodeContractText,
        contractIncomplete: contractAllowed && contractIncomplete,
        verificationPlan: episodeVerificationPlan,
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
          cardTitle,
          productScope,
          labels,
          description: record.card.description ?? '',
          contractText,
          contractIncomplete,
          verificationPlan,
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
      const receipt = body.match(OWNER_RECEIPT_RE)
      if (receipt) {
        const action = receipt[1]!
        const actor = receipt[2]!.trim()
        const fields = fieldLines(receipt[3])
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
