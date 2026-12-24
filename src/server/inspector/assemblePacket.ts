import { withoutReviewerCommands } from './reviewer/criteria'
import { DESIGN_CONTEXT_SCHEMA, type HierarchyRef } from '../../shared/designContext'
import { designHistory, unassignedParent } from '../reconciliation/designContext'
import { jiraWorkReadback, redactJiraText } from '../reconciliation/workReadback'
import { createHash } from 'node:crypto'
import {
  NO_CRITERIA_ID,
  criterionMatcher,
  REVIEW_PACKET_SCHEMA,
  isEvidenceStaleForBuild,
  isPacketEligibleForBatch,
  queueReportSchema,
  reviewPacketSchema,
  unmetCriteria,
  type DesignHistory,
  type EvidenceItem,
  type EvidenceMedia,
  type EvidenceRequest,
  type FindingBasis,
  type FindingState,
  type FindingWaiver,
  type PlanCriterion,
  type QueueReport,
  type QueueReportCard,
  type RelatedCard,
  type ReviewBuild,
  type ReviewFinding,
  type ReviewPacket,
  type ReviewRecommendation,
} from '../../shared/reviewPacket'
import type { VerificationPlan } from '../../shared/workflow'

export interface InspectorCardLink {
  type?: string
  label: string
  direction?: 'inward' | 'outward'
  target_key: string
}

export interface InspectorComment {
  id: string
  body: string
  created_at: string
  author?: string | null
  author_id?: string | null
  /** Optional explicit classification hint from structured tooling or fixtures. */
  kind?: 'worker_report' | 'independent_check' | 'waiver' | 'blocker' | 'substitute' | 'note'
  /** Optional structured evidence override for deterministic replay/fixtures. */
  criterion_ids?: string[]
  outcome?: 'pass' | 'fail' | 'blocked' | 'substitute' | 'missing' | 'not_generated'
  environment?: string
  role?: string
  build_revision?: string
  verifier?: string
  waiver?: FindingWaiver
  access_status?: 'available' | 'inaccessible'
  access_reason?: string | null
}

export interface InspectorAttachment {
  id: string
  filename: string
  mime_type: string
  size: number
  created_at: string | null
  author: string | null
  access: 'available' | 'inaccessible'
  access_reason?: string | null
  /** Bounded UTF-8 preview or extracted text when readable. */
  content_text?: string | null
  url?: string | null
  criterion_ids?: string[]
  build_revision?: string
  environment?: string
  role?: string
  outcome?: 'pass' | 'fail'
  basis?: FindingBasis
}

export type AttachmentReadState =
  | { status: 'available'; items: InspectorAttachment[] }
  | { status: 'not_readable_yet'; reason: string }
  | { status: 'unavailable'; reason: string }

export interface InspectorStatusChange {
  from: string | null
  to: string | null
  occurred_at: string
  entry_id?: string
}

export interface InspectorContractInput {
  version?: string | null
  revision_id?: string | null
  hash?: string | null
  design_context?: DesignHistory
  verification_plan?: VerificationPlan | null
  criterion_changed_at?: Record<string, string | null>
}

export interface AssembleReviewPacketInput {
  card: {
    id: string
    key: string
    title: string
    status: string
    url?: string | null
    updated_at: string
    owner?: string | null
    assignee?: string | null
    description?: string | null
    initiative?: HierarchyRef
    epic?: HierarchyRef
    links?: InspectorCardLink[]
  }
  contract?: InspectorContractInput | null
  comments: {
    items: InspectorComment[]
    complete: boolean
    truncated_reason?: string | null
  }
  attachments: AttachmentReadState
  status_history?: InspectorStatusChange[]
  build?: ReviewBuild | null
  extra_related_cards?: RelatedCard[]
  evidence_requests?: EvidenceRequest[]
  assembled_at?: string
}

const SHORT_LABEL_MAX = 256
const URL_PATTERN = /https?:\/\/[^\s<>)"']+/gi
const CONTRACT_ATTACHMENT_PATTERN = /^tinstar-contract-[a-f0-9-]+\.json$/i
const ATTACHED_COMMENT_PATTERN = /^Attached\s+(.+?)\s+\((\d+)\s+bytes\)\s+via\s+Tin\s+Star\s+\(([^)]+)\)\s+\[Jira attachment (\d+)\]/m
const WAIVER_PATTERN = /^[ \t]*(?:waiver granted|waived|waive|waiver)[ \t]*:[ \t]*(?!no\b|not\b|denied\b|none\b|requested\b)(\S.*)$/im
const SHA_PATTERN = /\b(?:build|revision|sha|commit|merged?)(?=([ \t]*[:=][ \t]*|[ \t]+)([A-Za-z0-9._-]{1,64})\b)/gi
const ROLE_PATTERN = /\brole\s*[:=]\s*([\w.-]+)/i
const ENV_PATTERN = /\benv(?:ironment)?\s*[:=]\s*([A-Za-z0-9._-]{2,64})\b/i
const PR_URL_PATTERN = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/i

function clampLabel(value: string, fallback = 'unknown'): string {
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return trimmed.length <= SHORT_LABEL_MAX ? trimmed : trimmed.slice(0, SHORT_LABEL_MAX)
}

function normalizeIsoDateTime(value: string | null | undefined, fallback: string): string {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  return fallback
}

function safeHttpOrRelativeUrl(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim().replace(/[.,;!]+$/, '')
  if (!trimmed || trimmed.length > 2048 || /[\t\r\n\\]/.test(trimmed) || trimmed.startsWith('//')) return null
  try {
    const absolute = /^[a-z][a-z\d+.-]*:/i.test(trimmed)
    const parsed = new URL(trimmed, absolute ? undefined : 'https://review.invalid')
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null
    if (!absolute && parsed.origin !== 'https://review.invalid') return null
    return trimmed
  } catch {
    return null
  }
}

function extractUrls(text: string): string[] {
  const urls: string[] = []
  for (const match of text.match(URL_PATTERN) ?? []) {
    const safe = safeHttpOrRelativeUrl(match)
    if (safe && !urls.includes(safe)) urls.push(safe)
  }
  return urls
}

const NEGATED_PASS = /\b(?:not|never|no|\w+n['’]t|0|zero)\s+(?:(?:a|yet|(?:all\s+)?\d+)\s+)?(?:(?:tests?|checks?)\s+)?(?:pass(?:ed)?|ok|verified correct)\b/gi

function hasFailure(line: string): boolean {
  const results = line.replace(/\b(?:0|zero|no)\s+(?:(?:tests?|checks?)\s+)?fail(?:ed)?\b/gi, '')
  if (/(?:^|[:–—-])\s*not ok\b|\bnot ok\s+\d+\b/i.test(results)) return true
  if (!/\bFAIL(?:ED)?\b/.test(results)) {
    return /\b(?:tests?|checks?|verification|result|status|outcome|\d+)\s*[:=-]?\s+fail(?:ed)?\b|^\s*fail(?:ed)?\b|\bfailed with\b|\bfailed (?:before|after) (?:the )?(?:fix|change|patch)\b/i.test(results)
  }

  const recovery = /\bFAILED(?:\s+(?:\([^()]*\)|`[^`]*`))?\s+(?:before (?:the )?(?:fix|change|patch)|on the original code)\s*[,;]\s*PASSED(?:\s+(\([^()]*\)|`[^`]*`))?(?: after (?:it|(?:the )?(?:fix|change|patch))| on (?:PR|pull request) #?\d+)?(?:[.!]?\s*$|\s*;(.*)$)/.exec(results)
  return !recovery || (recovery[1] ?? '').match(NEGATED_PASS) !== null
    || (recovery[2] !== undefined && !/^\s*([1-9]\d*)\/\1 (?:[\w-]+ ){0,3}(?:tests|checks|scenarios) passed(?: in PR #\d+)?[.!]?\s*$/i.test(recovery[2]))
    // A quoted test name may contain "failed" without being a result.
    || (results.slice(0, recovery.index).replace(/`[^`]*`/g, '') + results.slice(recovery.index)).match(/\b(?:fail(?:ed)?|not ok)\b/gi)?.length !== 1
    || /\b(?:not|never|\w+n['’]t|after (?:the )?(?:fix|change|patch))\b/i.test(results.slice(0, results.lastIndexOf('PASSED')))
}

function failureLine(text: string) {
  return text.split(/\r?\n/).find(hasFailure)
}

function failureNote(text: string, fallback: string) {
  const line = failureLine(text)
  return line ? clampLabel(redactJiraText(line)) : fallback
}

function textVerdict(text: string) {
  // An explicit capture gap can quote a passing check in its explanation.
  if (/^\s*(?:>\s*)?Proof not generated:/im.test(text)) return 'not_generated'
  if (/^\s*(?:>\s*)?Proof missing:/im.test(text)) return 'missing'
  if (failureLine(text)) return 'fail'
  if (/\b(?:substitute\s+evidence|simulation\s+only)\b/i.test(text)) return 'substitute'
  const results = text.replace(NEGATED_PASS, '')
  if (/\bPASS(?:ED)?\b|^\s*OK\s*$/m.test(results)
    || /\b(?:verified correct|all [1-9]\d* (?:tests?|checks?) pass(?:ed)?)\b/i.test(results)) return 'pass'
  return 'info'
}

function grantedWaiver(line: string) {
  const scope = WAIVER_PATTERN.exec(line)?.[1]
  return scope && !/\b(?:denied|rejected|revoked|not granted|not approved)\b/i.test(scope) ? scope.trim() : undefined
}

function confirmsPass(fullText: string, id: string, matchIds: ReturnType<typeof criterionMatcher>): boolean {
  if (!matchIds(fullText).length) return true
  const lines = fullText.split(/\r?\n/)
  const leadIds = (line: string) => {
    let rest = line.replace(/\*\*/g, '').replace(/^\s*#+\s*/, '')
      .replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?(?:criterion\s*:?\s+)?/i, '').trim()
    const ids: string[] = []
    for (const found of matchIds(rest)) {
      const separator = ids.length ? /^\s*(?:,|&|and\b)\s*/i.exec(rest)?.[0] : ''
      if (separator === undefined || !rest.startsWith(found, separator.length)) break
      ids.push(found)
      rest = rest.slice(separator.length + found.length)
    }
    return ids
  }
  const onlyId = (line: string) => {
    if (/^\s*#/.test(line)) return []
    const text = line.replace(/\*\*/g, '').replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?(?:criterion\s*:?\s+)?/i, '')
      .replace(/:$/, '').trim()
    const ids = matchIds(text)
    return ids.length === 1 && text === ids[0] ? ids : []
  }
  const failureTotal = (line: string) => /\b[1-9]\d*\s+(?:tests?\s+)?failed\b/i.test(line) || /\bfailed:\s*[1-9]\d*\b/i.test(line)
    || /\btests?:\s*[1-9]\d*\s+failed\b/i.test(line)
  const nearest = (index: number) => {
    for (let i = index - 1; i >= 0; i--) {
      const heading = /^\s*(#+)\s/.test(lines[i]!) || /^\s*Summary:\s*$/i.test(lines[i]!)
      const label = onlyId(lines[i]!)
      if (label.length) return { ids: label, label: true, at: i }
      if (heading && matchIds(lines[i]!).length) return { ids: matchIds(lines[i]!), label: false, at: i }
    }
    return { ids: [] as string[], label: false, at: -1 }
  }
  const plainListIds = (line: string) => {
    if (/^\s*#/.test(line) || leadIds(line).length) return [] as string[]
    const ids = matchIds(line)
    if (ids.length < 2) return [] as string[]
    let rest = line
    for (const [i, found] of ids.entries()) {
      const at = rest.indexOf(found)
      if (at < 0) return [] as string[]
      if (i > 0 && !/^\s*(?:,|&|and)\s*$/i.test(rest.slice(0, at))) return [] as string[]
      rest = rest.slice(at + found.length)
    }
    return ids
  }
  let inSummary = false
  for (const [index, line] of lines.entries()) {
    if (/^\s*(#+)\s/.test(line) || /^\s*Summary:\s*$/i.test(line)) {
      inSummary = !matchIds(line).length && /^\s*(?:#+\s+)?Summary\b/i.test(line)
    } else if (onlyId(line).length) inSummary = false
    if (!hasFailure(line)) continue
    const named = matchIds(line)
    const started = leadIds(line)
    const near = nearest(index)
    const failId = /^(?:FAIL|FAILED)(?:\s*[:\-–—]\s*|\s+)(\S+)/i.exec(line.replace(/\*\*/g, '').replace(/^\s*#+\s*/, '')
      .replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?/, '').trim())
    const totalUnclear = failureTotal(line) && (inSummary || near.at < 0)
    const clear = started.length > 0
      || (failId != null && named.length === 1 && named[0] === matchIds(failId[1]!)[0])
      || (named.length === 0 && !inSummary && near.ids.length > 0)
      || (named.length === 1 && !totalUnclear)
    if (!clear) return false
  }
  return lines.some((line, index) => {
    if (textVerdict(line) !== 'pass') return false
    const named = matchIds(line)
    if (named.length === 1 && named[0] === id) return true
    if (leadIds(line).includes(id) || plainListIds(line).includes(id)) return true
    if (leadIds(line).length) return false
    const near = nearest(index)
    return near.ids.length === 1 && near.ids[0] === id
  })
}

function unconfirmedPassIds(
  text: string,
  ids: string[],
  multi: boolean,
  matchIds: ReturnType<typeof criterionMatcher>,
): string[] | undefined {
  if (!multi) return undefined
  const marked = ids.filter(cid => !confirmsPass(text, cid, matchIds))
  return marked.length ? marked : undefined
}

function criterionParts(text: string, criterionIds: string[], matchIds: ReturnType<typeof criterionMatcher>, explicit: boolean) {
  if (criterionIds.length < 2) return [{ criterionIds, text }]

  const sections = new Map(criterionIds.map(id => [id, [] as string[]]))
  const outside: string[] = []
  let active: string[] = []
  let depth = 0
  let inSummary = false
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    const heading = /^\s*(#+)\s/.exec(line)?.[1]?.length ?? 0
    let inline: string[] | undefined
    if (heading || /^\s*Summary:\s*$/i.test(line)) {
      const ids = matchIds(line)
      inSummary = !ids.length && /^\s*(?:#+\s+)?Summary\b/i.test(line)
      if (inSummary || ids.length || !depth || heading <= depth) {
        active = ids
        depth = ids.length ? heading : 0
      }
    } else {
      let rest = line.replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?(?:criterion\s*:?\s+)?/i, '')
      const ids: string[] = []
      const mentioned = matchIds(rest)
      for (const id of mentioned) {
        const separator = ids.length ? /^\s*(?:,|&|and\b)\s*/i.exec(rest)?.[0] : ''
        if (separator === undefined || !rest.startsWith(id, separator.length)) break
        const end = separator.length + id.length
        if (/[\w-]/.test(rest.charAt(end))) break
        ids.push(id)
        rest = rest.slice(end)
      }
      if (ids.length && /^\s*:?\s*$/.test(rest)) {
        active = ids
        inSummary = false
        depth = 0
      } else if (ids.length && (/^\s*(?:[:–—(\[-]|(?:PASS(?:ED)?|OK)\b)/.test(rest) || /^\s*(?:fail(?:ed)?|not ok)\b/i.test(rest))) {
        inline = ids
        if (!depth || active.length > 1) {
          active = []
          depth = 0
        }
      } else if (inSummary && mentioned.length === 1 && hasFailure(line)) {
        inline = mentioned
      } else if (ids.length) {
        // Prose can describe a failure in this section, but a quoted PASS isn't proof.
        // Without a heading, don't extend a bare label across an ambiguous reference.
        inline = active
        if (!depth) active = []
        if (textVerdict(line) === 'pass') continue
      }
    }
    const targets = inline ?? active
    if (!targets.length) outside.push(line)
    for (const id of targets) sections.get(id)?.push(line)
  }

  if (outside.length === lines.length) return [{ criterionIds, text }]
  const shared = outside.filter(line => !grantedWaiver(line)).join('\n')
  const common = outside.filter(line => grantedWaiver(line) || textVerdict(line) !== 'pass')
  const sharedFailure = textVerdict(shared) === 'fail'
  return [...sections]
    .filter(([, lines]) => explicit || lines.length || sharedFailure)
    .map(([id, lines]) => ({ criterionIds: [id], text: [...common, ...lines].join('\n') }))
}

function inferEnvironment(text: string): string {
  const explicit = ENV_PATTERN.exec(text)?.[1]
  if (explicit) return explicit
  if (/\bisolated-ci\b/i.test(text)) return 'isolated-ci'
  if (/\bstaging\b/i.test(text)) return 'staging'
  if (/\bprod(?:uction)?\b/i.test(text)) return 'production'
  if (/\blab\b/i.test(text)) return 'lab'
  if (/\bsim(?:ulator)?\b/i.test(text)) return 'simulator'
  return 'unspecified'
}

function inferBuildFromText(text: string): { revision: string | null; url: string | null } {
  const pr = safeHttpOrRelativeUrl(PR_URL_PATTERN.exec(text)?.[0])
  const commit = /https?:\/\/[^\s/]+\/[^\s?#]+?\/commits?\/([a-f0-9]{7,40})\b/i.exec(text)
  if (commit) return { revision: commit[1]!, url: safeHttpOrRelativeUrl(commit[0]) }
  let prose: string | undefined
  for (const match of text.matchAll(SHA_PATTERN)) {
    const token = match[2]!
    if (/^\d{4}-\d{2}-\d{2}|^[A-Z]+-\d+$/.test(token)) continue
    if (!/\d/.test(token) && !/^[a-f]{7,40}$/i.test(token)) continue
    if (match[1]!.trim()) return { revision: token, url: pr }
    if (!/^\d{1,6}$/.test(token)) prose ??= token
  }
  if (prose) return { revision: prose, url: pr }
  return { revision: pr ? clampLabel(pr) : null, url: pr }
}

function statedCriteria(description: string): string[] {
  const lines: string[] = []
  let active = false
  for (const raw of description.split(/\r?\n/)) {
    const line = raw.trim().replace(/\*\*/g, '')
    if (/^(?:#+\s*)?(?:acceptance(?: criteria)?|success(?: criteria)?|done[- ]when)\s*:?$/i.test(line)) {
      active = true
    } else if (/^(?:#|Tin Star |(?:notes?|context|out of scope|scope|background|references|implementation|dependencies|testing|description|requirements|non-goals):$)/i.test(line)) {
      active = false
    } else if (active && line) {
      lines.push(line.replace(/^(?:[-*•]|\d+[.)])?\s*(?:\[[ xX]\])?\s*/, ''))
    }
  }
  return lines.filter(Boolean)
}

function packetDesign({ card, contract }: AssembleReviewPacketInput): DesignHistory {
  const history = contract?.design_context
  // The current card can supply missing details for a lone legacy import.
  // Never backdate live fields into an approved or superseded snapshot.
  if (history && (!history.original.inferred || history.amendments.length || history.history_incomplete)) return history
  const description = card.description?.trim() ? card.description : null
  const source = card.key + (description ? ' description' : ' card')
  const original = history?.original
  const background = original?.background ?? description
  // Only copy explicitly labelled statements into more specific fields.
  const statement = (pattern: RegExp) => description?.match(pattern)?.[1]?.trim() || null
  return designHistory({
    schema: DESIGN_CONTEXT_SCHEMA, source: original?.source ?? source, inferred: true,
    initiative: card.initiative ?? original?.initiative ?? unassignedParent(),
    epic: card.epic ?? original?.epic ?? unassignedParent(),
    background, background_inferred: background !== null,
    background_source: original?.background_source ?? (background ? source : null),
    broader_objective: original?.broader_objective ?? statement(/^(?:broader objective|goal):[ \t]*(.+)$/im),
    problem: original?.problem ?? statement(/^problem:[ \t]*(.+)$/im),
    original_design_intent: original?.original_design_intent ?? statement(/^(?:original )?design intent:[ \t]*(.+)$/im),
    rationale: original?.rationale ?? statement(/^rationale:[ \t]*(.+)$/im),
    design_references: original?.design_references ?? [],
    acceptance_criteria: original?.acceptance_criteria ?? statedCriteria(description ?? ''),
    verification_plan: contract?.verification_plan ?? null,
    contract_version: contract?.hash ?? contract?.version ?? null, revision_id: contract?.revision_id ?? null,
  })
}

function inferPlanFromCard(card: AssembleReviewPacketInput['card'], contract?: InspectorContractInput | null): PlanCriterion[] {
  if (contract?.verification_plan) {
    return contract.verification_plan.criteria.map(criterion => ({
      criterion_id: criterion.criterion_id,
      source_kind: 'contract',
      outcome: criterion.outcome,
      method: criterion.method,
      setup: {
        environment: criterion.setup.environment,
        role: criterion.setup.role,
        data: criterion.setup.data,
        ...(criterion.setup.build ? { build: criterion.setup.build } : {}),
        equipment: criterion.setup.equipment,
        steps: criterion.setup.steps,
      },
      proof_required: criterion.proof_required,
      ...(criterion.proof_location ? { proof_location: criterion.proof_location } : {}),
      reviewer: criterion.reviewer,
      owner_reserved: criterion.owner_reserved ?? null,
      release_checks: criterion.release_checks,
    }))
  }

  const history = contract?.design_context
  const effective = history?.amendments.at(-1)?.revision ?? history?.original
  const lines = (effective?.acceptance_criteria.length ? effective.acceptance_criteria : statedCriteria(card.description ?? ''))
    .map(text => withoutReviewerCommands(text).trim()).filter(Boolean)
  const rawCriteria = lines.length ? lines : ['The card states no checks.']
  const reviewer = clampLabel(card.assignee ? `owner:${card.assignee}` : 'owner:review')
  const reserved = new Set<string>()
  const parsed = rawCriteria.map(text => {
    const idMatch = /^(AC-\d+)\b[:\s-]*(.*)$/i.exec(text)
    const id = lines.length ? idMatch?.[1]?.toUpperCase() : NO_CRITERIA_ID
    const body = (idMatch?.[2]?.trim() || text).slice(0, 12000)
    if (!id || reserved.has(id)) return { id: null, body }
    reserved.add(id)
    return { id, body }
  })
  let nextId = 1
  return parsed.map(({ id, body }) => {
    let criterionId = id
    if (!criterionId) {
      do {
        criterionId = `AC-${String(nextId++).padStart(2, '0')}`
      } while (reserved.has(criterionId))
    }
    return {
      criterion_id: criterionId,
      source_kind: lines.length ? 'listed' : 'placeholder',
      outcome: {
        given: `Card ${card.key} was submitted for review without a structured prepro verification plan`,
        when: `The reviewer checks inferred requirement ${criterionId}`,
        expect: body,
        fails_if: `Observed behavior or deliverable fails to satisfy: ${body}`,
      },
      method: 'inferred_review',
      setup: {
        environment: 'unspecified',
        role: 'reviewer',
        data: `Inferred from ${card.key} description and review history`,
        equipment: 'unspecified',
        steps: [`Inspect card ${card.key} comments, links, and attachments for ${criterionId}`],
      },
      proof_required: `Inferred proof covering: ${body}`,
      reviewer,
      owner_reserved: null,
      release_checks: [],
    }
  })
}

function resolveReviewCycle(input: AssembleReviewPacketInput, fallbackTimestamp: string) {
  const reviewEntries = (input.status_history ?? [])
    .filter(change => change.to === 'Ready for Review' || change.to === 'Review')
    .sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at))
  const latest = reviewEntries.at(-1)
  if (latest) {
    const suffix = latest.entry_id ? latest.entry_id : normalizeIsoDateTime(latest.occurred_at, fallbackTimestamp)
    return {
      id: clampLabel(`rc-${input.card.key}-${suffix}`),
      submitted: Date.parse(latest.occurred_at),
      previous: reviewEntries.length > 1 ? Date.parse(reviewEntries.at(-2)!.occurred_at) : -Infinity,
    }
  }
  const submissions = input.comments.items.filter(comment => /\bSubmit for Review\b/i.test(comment.body))
  const submitComment = submissions.at(-1)
  if (submitComment) {
    return {
      id: clampLabel(`rc-${input.card.key}-c${submitComment.id}`),
      submitted: Date.parse(submitComment.created_at),
      previous: submissions.length > 1 ? Date.parse(submissions.at(-2)!.created_at) : -Infinity,
    }
  }
  return { id: clampLabel(`rc-${input.card.key}-current`), submitted: null }
}

function resolveBuild(
  input: AssembleReviewPacketInput,
): ReviewBuild {
  if (input.build) return input.build
  for (const comment of [...input.comments.items].reverse()) {
    if (comment.build_revision) {
      return {
        kind: 'deliverable',
        revision: clampLabel(comment.build_revision),
        url: safeHttpOrRelativeUrl(extractUrls(comment.body)[0]) ?? safeHttpOrRelativeUrl(input.card.url),
      }
    }
    const inferred = inferBuildFromText(comment.body.replace(ATTACHED_COMMENT_PATTERN, ''))
    if (inferred.revision) {
      return {
        kind: inferred.url && PR_URL_PATTERN.test(inferred.url) ? 'pr' : 'deliverable',
        revision: inferred.revision,
        url: inferred.url ?? safeHttpOrRelativeUrl(input.card.url),
      }
    }
  }
  const fromDesc = inferBuildFromText(input.card.description ?? '')
  return {
    kind: fromDesc.url && PR_URL_PATTERN.test(fromDesc.url) ? 'pr' : 'card',
    revision: fromDesc.revision ?? 'unidentified',
    url: fromDesc.url ?? safeHttpOrRelativeUrl(input.card.url),
  }
}

function isRoutineStatusComment(body: string): boolean {
  return /^(?:Start|Queue|Prioritize|Fast-track|Request Decision|Answer Decision|Block|Resolve Wait|Dequeue|Park)\s+via\s+Tin\s+Star\b/i.test(body.trim())
}

function isIndependentComment(comment: InspectorComment): boolean {
  if (comment.kind === 'independent_check') return true
  if (comment.kind === 'worker_report') return false
  if (comment.verifier && !/^worker:/i.test(comment.verifier)) return true
  return /^\s*(?:\[?independent(?:\s+check)?\]?|inspector\s*:)/im.test(comment.body)
}

function isProofBearingComment(comment: InspectorComment, verdict: ReturnType<typeof textVerdict>): boolean {
  if (comment.outcome || comment.access_status === 'inaccessible' || (comment.kind && comment.kind !== 'note')) return true
  if (isRoutineStatusComment(comment.body)) return false
  if (ATTACHED_COMMENT_PATTERN.test(comment.body) || WAIVER_PATTERN.test(comment.body) || verdict !== 'info') return true
  if (/\b(?:Submit for Review|Verification|Verified|Test(?:s)?\s+pass|Tests?\s+fail|FAIL(?:ED)?|PASS(?:ED)?|waive[dr]?|screenshot|evidence|proof)\b/i.test(comment.body)) {
    return true
  }
  return extractUrls(comment.body).length > 0
}

function mediaKindFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase()
  if (lower.startsWith('image/')) return 'image'
  if (lower.startsWith('video/')) return 'video'
  if (lower.includes('csv') || lower.includes('json') || lower.startsWith('text/')) return 'log'
  return 'attachment'
}

interface ParsedSignal {
  hasProof: boolean
  evidenceId: string
  criterionIds: string[]
  basis: FindingBasis
  outcome: Exclude<FindingState, 'unknown' | 'stale'> | 'info'
  verifier: string
  capturedAt: string
  buildRevision: string
  note: string
  waiver?: FindingWaiver
  accessReason: string | null
  unconfirmedPassIds?: string[]
}

function isGap(signal: ParsedSignal): signal is ParsedSignal & { outcome: 'missing' | 'inaccessible' | 'not_generated' } {
  return signal.outcome === 'missing' || signal.outcome === 'inaccessible' || signal.outcome === 'not_generated'
}

/**
 * Assemble a `tinstar.review-packet.v1` record from card metadata, contract/plan,
 * paginated comments, and attachments. Pure over already-read data; never mutates
 * cards or approves reviews.
 */
export function assembleReviewPacket(input: AssembleReviewPacketInput, options: { trustIndependentComments?: boolean } = {}): ReviewPacket {
  const assembledAt = normalizeIsoDateTime(input.assembled_at, new Date().toISOString())
  const fallbackTime = normalizeIsoDateTime(input.card.updated_at, assembledAt)
  input = { ...input, comments: { ...input.comments, items: input.comments.items
    .map(c => ({ ...c, created_at: normalizeIsoDateTime(c.created_at, fallbackTime) }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at)) } }
  const history = input.contract?.design_context
  if (history?.original.inferred && !history.amendments.length && !history.history_incomplete) {
    const { original } = history
    input.contract = {
      ...input.contract,
      verification_plan: input.contract?.verification_plan ?? original.verification_plan,
      version: input.contract?.version ?? original.contract_version,
      revision_id: input.contract?.revision_id ?? original.revision_id,
    }
  }
  const importKind = input.contract?.verification_plan ? 'live' : 'inferred'
  const plan = inferPlanFromCard(input.card, input.contract)
  const validCriteria = new Set(plan.filter(c => importKind === 'live' || c.criterion_id !== NO_CRITERIA_ID).map(c => c.criterion_id))
  const extractCriterionIds = criterionMatcher(validCriteria)
  const singleCriterionId = validCriteria.size === 1 ? plan[0]!.criterion_id : null
  const build = resolveBuild(input)
  const cycle = resolveReviewCycle(input, fallbackTime)
  let submissionEvidenceId: string | undefined

  const relatedMap = new Map<string, RelatedCard>()
  for (const link of input.card.links ?? []) {
    const key = clampLabel(link.target_key)
    const reason = clampLabel(link.label || link.type || 'related')
    const dedupeKey = `${key}::${reason}`
    if (!relatedMap.has(dedupeKey)) relatedMap.set(dedupeKey, { key, reason })
  }
  for (const extra of input.extra_related_cards ?? []) {
    const key = clampLabel(extra.key)
    const reason = clampLabel(extra.reason)
    const dedupeKey = `${key}::${reason}`
    if (!relatedMap.has(dedupeKey)) relatedMap.set(dedupeKey, { key, reason })
  }
  const relatedCards = [...relatedMap.values()]

  const provenance = new Map<string, { ids: string[]; build: string; environment: string; role: string }>()
  const evidence: EvidenceItem[] = []
  const signals: ParsedSignal[] = []
  const seenEvidenceIds = new Set<string>()
  const pushEvidence = (item: EvidenceItem) => {
    if (seenEvidenceIds.has(item.evidence_id)) return
    seenEvidenceIds.add(item.evidence_id)
    evidence.push(item)
  }

  for (const original of input.comments.items) {
    const attachedMatch = ATTACHED_COMMENT_PATTERN.exec(original.body)
    const comment = attachedMatch ? { ...original, body: original.body.replace(ATTACHED_COMMENT_PATTERN, '').trim() } : original
    const verdict = textVerdict(comment.body)
    if (!isProofBearingComment(original, verdict)) continue
    const capturedAt = comment.created_at
    const noteCriteria = extractCriterionIds(comment.body)
    const textCriteria = attachedMatch && !noteCriteria.length ? extractCriterionIds(attachedMatch[1]!) : noteCriteria
    const candidates = comment.criterion_ids?.filter(id => validCriteria.has(id))
      ?? (textCriteria.length || !singleCriterionId ? textCriteria : [singleCriterionId])

    const parts = criterionParts(comment.body, candidates, extractCriterionIds, comment.criterion_ids != null)
    const criterionIds = parts.flatMap(part => part.criterionIds)
    const independent = options.trustIndependentComments !== false && isIndependentComment(comment)
    const basis: FindingBasis = independent ? 'independent' : 'reported'
    const urls = extractUrls(comment.body)
    const commentBuild = clampLabel(comment.build_revision ?? inferBuildFromText(comment.body).revision ?? 'unreported')
    const environment = clampLabel(comment.environment ?? inferEnvironment(comment.body))
    const role = clampLabel(comment.role ?? ROLE_PATTERN.exec(comment.body)?.[1] ?? (independent ? 'independent-reviewer' : comment.kind === 'waiver' ? 'owner' : 'worker'))
    const attachment = attachedMatch && input.attachments.status === 'available'
      ? input.attachments.items.find(a => a.id === attachedMatch[4])
      : undefined
    const missingAttachment = attachedMatch && input.attachments.status === 'available' && !attachment
    if (attachment) {
      provenance.set(attachment.id, { ids: criterionIds, build: commentBuild, environment, role })
      if (!comment.body && !comment.outcome && !comment.kind && !comment.waiver && !comment.verifier && !comment.access_status) continue
    }
    const reportedBy = clampLabel(
      comment.verifier
      ?? comment.author
      ?? comment.author_id
      ?? (independent ? 'inspector:review' : 'worker:reported'),
    )
    const accessInaccessible = comment.access_status === 'inaccessible'
    const accessReason = accessInaccessible ? comment.access_reason ?? 'Evidence link or attachment was inaccessible' : null

    const media: EvidenceMedia[] = urls.map(url => ({
      kind: PR_URL_PATTERN.test(url) ? 'pr' : 'link',
      url,
      caption: comment.body.split(/\r?\n/)[0]!.slice(0, 300),
    }))
    if (attachedMatch && media.length === 0) {
      media.push({
        kind: 'attachment',
        url: safeHttpOrRelativeUrl(attachment?.url),
        caption: `${attachedMatch[1]} (${attachedMatch[2]} bytes)`,
      })
    }

    const evidenceId = clampLabel(`comment-${comment.id}`)
    // Comments are chronological. A later progress note or PR link alone
    // must not displace the worker's last result for this submission.
    const at = Date.parse(capturedAt)
    if (cycle.submitted !== null && at <= cycle.submitted && at > cycle.previous
      && role === 'worker' && !isIndependentComment(comment) && !accessInaccessible && comment.body.trim()
      && !/^inspector:/i.test(reportedBy)
      && (attachment || media.some(item => item.url && /\.(?:mp4|webm|mov|png|jpe?g|pdf|log)(?:[?#]|$)/i.test(item.url)) || comment.outcome
        || verdict === 'pass' || verdict === 'fail'
        || /\b(?:passed|failed|verified|observed|tested|results?\s*:|proof\s*:|evidence\s*:)/i.test(comment.body))) {
      submissionEvidenceId = evidenceId
    }
    const cardUrl = safeHttpOrRelativeUrl(input.card.url)
    pushEvidence({
      evidence_id: evidenceId,
      criterion_ids: criterionIds,
      source: {
        kind: 'jira_comment',
        id: comment.id,
        url: cardUrl ? safeHttpOrRelativeUrl(`${cardUrl}?focusedCommentId=${encodeURIComponent(comment.id)}`) : null,
      },
      captured_at: capturedAt,
      environment,
      role,
      build_revision: commentBuild,
      reported_by: reportedBy,
      basis,
      ...(accessInaccessible ? {} : { observation: comment.body.slice(0, 12000) }),
      access: accessInaccessible
        ? { status: 'inaccessible', reason: accessReason }
        : { status: 'available', reason: null },
      media,
    })

    for (const part of parts) {
      let outcome: ParsedSignal['outcome'] = 'info'
      let waiver: FindingWaiver | undefined
      const scopes: string[] = []
      const outsideWaiverBody = part.text.split(/\r?\n/).filter(line => {
        const scope = grantedWaiver(line)
        if (scope) scopes.push(scope)
        return !scope
      }).join('\n')
      const bodyVerdict = outsideWaiverBody === comment.body ? verdict : textVerdict(outsideWaiverBody)
      if (accessInaccessible) {
        outcome = 'inaccessible'
      } else if (comment.outcome && comment.outcome !== 'pass') {
        outcome = comment.outcome
      } else if (comment.outcome === 'pass') {
        if (missingAttachment) {
          outcome = 'missing'
        } else if (!attachedMatch || attachment?.access === 'available') {
          outcome = 'pass'
        }
      } else if (comment.kind === 'waiver' && comment.waiver) {
        outcome = 'waived'
        waiver = comment.waiver
      } else if (comment.kind === 'blocker') {
        outcome = 'blocked'
      } else if (comment.kind === 'substitute') {
        outcome = 'substitute'
      } else if (bodyVerdict === 'missing' || bodyVerdict === 'not_generated') {
        outcome = bodyVerdict
      } else if (bodyVerdict === 'fail') {
        outcome = 'fail'
      } else if (scopes.length) {
        outcome = 'waived'
        waiver = { source: clampLabel(`${reportedBy} (comment ${comment.id})`), scope: scopes.join('\n').slice(0, 1000) }
      } else if (bodyVerdict === 'substitute') {
        outcome = 'substitute'
      } else if (missingAttachment) {
        outcome = 'missing'
      } else if ((!attachedMatch || attachment?.access === 'available') && bodyVerdict === 'pass') {
        outcome = 'pass'
      }

      const note = outcome === 'missing' && missingAttachment
        ? 'Referenced attachment missing from inventory.' : (part.text.trim() || original.body).slice(0, 1000)
      signals.push({
        hasProof: media.some(item => item.kind !== 'pr' && item.url !== null),
        evidenceId,
        criterionIds: part.criterionIds,
        basis,
        outcome,
        verifier: reportedBy,
        capturedAt,
        buildRevision: commentBuild,
        note: outcome === 'fail' ? failureNote(outsideWaiverBody, note) : note,
        waiver,
        accessReason,
        unconfirmedPassIds: outcome === 'pass' && comment.outcome !== 'pass'
          ? unconfirmedPassIds(comment.body, part.criterionIds, candidates.length > 1, extractCriterionIds)
          : undefined,
      })
    }
  }

  if (input.attachments.status === 'available') {
    for (const att of input.attachments.items) {
      if (CONTRACT_ATTACHMENT_PATTERN.test(att.filename)) continue
      const capturedAt = normalizeIsoDateTime(att.created_at, fallbackTime)
      const fromText = att.content_text ? extractCriterionIds(att.content_text) : []
      const fromName = extractCriterionIds(att.filename)
      const ref = provenance.get(att.id)
      const tags = [fromText, fromName, ref?.ids].find(ids => ids?.length)
      const candidates = att.criterion_ids?.filter(id => validCriteria.has(id)) ?? tags ?? (singleCriterionId ? [singleCriterionId] : [])
      const attUrl = safeHttpOrRelativeUrl(att.url)
        ?? safeHttpOrRelativeUrl(`/api/reconciliation/attachments?card_id=${encodeURIComponent(input.card.id)}&attachment_id=${encodeURIComponent(att.id)}`)
      const text = att.content_text ?? ''
      const parts = criterionParts(text, candidates, extractCriterionIds, att.criterion_ids != null)
      const criterionIds = parts.flatMap(part => part.criterionIds)
      const attBuild = clampLabel(att.build_revision ?? inferBuildFromText(text).revision ?? ref?.build ?? 'unreported')
      const inferredEnv = inferEnvironment(text)
      const environment = clampLabel(att.environment ?? (inferredEnv === 'unspecified' ? ref?.environment ?? inferredEnv : inferredEnv))
      const role = clampLabel(att.role ?? ROLE_PATTERN.exec(text)?.[1] ?? ref?.role ?? (att.basis === 'independent' ? 'independent-reviewer' : 'worker'))
      const reportedBy = clampLabel(att.author ?? 'worker:attachment')
      const evidenceId = clampLabel(`att-${att.id}`)
      const isAvailable = att.access === 'available'
      pushEvidence({
        evidence_id: evidenceId,
        criterion_ids: criterionIds,
        source: {
          kind: 'jira_attachment',
          id: att.id,
          url: attUrl,
        },
        captured_at: capturedAt,
        environment,
        role,
        build_revision: attBuild,
        reported_by: reportedBy,
        basis: att.basis ?? 'reported',
        access: isAvailable
          ? { status: 'available', reason: null }
          : { status: 'inaccessible', reason: att.access_reason ?? 'Attachment content could not be read' },
        media: isAvailable
          ? [{
            kind: mediaKindFromMime(att.mime_type),
            url: attUrl,
            caption: `${att.filename} (${att.size} bytes)`,
          }]
          : [],
      })

      const note = isAvailable
        ? `Attachment ${att.filename} (${att.size} bytes) available.`
        : `Attachment ${att.filename} inaccessible: ${att.access_reason ?? 'unavailable'}.`
      for (const part of parts) {
        const outcome = isAvailable ? att.outcome ?? textVerdict(part.text) : 'inaccessible'
        signals.push({
          hasProof: isAvailable,
          evidenceId,
          criterionIds: part.criterionIds,
          basis: att.basis ?? 'reported',
          outcome,
          verifier: reportedBy,
          capturedAt,
          buildRevision: attBuild,
          note: outcome === 'fail' ? failureNote(part.text, note) : note,
          accessReason: isAvailable ? null : (att.access_reason ?? 'Attachment inaccessible'),
          unconfirmedPassIds: outcome === 'pass' && !att.outcome
            ? unconfirmedPassIds(text, part.criterionIds, candidates.length > 1, extractCriterionIds)
            : undefined,
        })
      }
    }
  }

  signals.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
  const firstCurrent = signals.findIndex(s => s.buildRevision === build.revision)
  const findings: ReviewFinding[] = plan.map(criterion => {
    const cid = criterion.criterion_id
    const changes = input.contract?.criterion_changed_at
    const changedAt = changes && Object.hasOwn(changes, cid) ? Date.parse(changes[cid] ?? '') : undefined
    const activeSignals: ParsedSignal[] = []
    const staleSignals: ParsedSignal[] = []
    let hasOldBuild = false
    for (const [index, signal] of signals.entries()) {
      if (!signal.criterionIds.includes(cid)) continue
      const wrongBuild = build.revision !== 'unidentified' && signal.buildRevision !== 'unreported'
        && isEvidenceStaleForBuild({ build_revision: signal.buildRevision }, build.revision)
      if (wrongBuild) {
        hasOldBuild = true
        if (firstCurrent < 0 || index < firstCurrent) activeSignals.length = 0
      }
      if (!wrongBuild && (changedAt === undefined || Date.parse(signal.capturedAt) >= changedAt)) {
        activeSignals.push(signal)
      } else {
        staleSignals.push(signal)
      }
    }
    const latestStale = staleSignals.at(-1)
    const hasCurrentVerdict = activeSignals.some(s => s.outcome !== 'info'
      && (s.outcome !== 'pass' || s.buildRevision !== 'unreported'))
    const priorBuildResolved = staleSignals.some(s => s.buildRevision === build.revision
      && (s.hasProof || (s.outcome !== 'info' && !isGap(s))))
    const hasNewProof = activeSignals.some(s => s.hasProof
      && (!hasOldBuild || priorBuildResolved || s.buildRevision === build.revision))
    if (latestStale && !hasCurrentVerdict && !hasNewProof) {
      const unknown = changedAt !== undefined && !Number.isFinite(changedAt)
      return {
        criterion_id: cid,
        state: unknown ? 'unknown' : 'stale',
        basis: 'independent',
        verifier: 'inspector:assembler',
        checked_at: assembledAt,
        evidence_ids: staleSignals.map(s => s.evidenceId),
        note: unknown ? 'Contract revision time unavailable.' : `Evidence predates the criterion revision or targets a different build than ${build.revision}.`,
      }
    }
    const available = activeSignals.filter(s => !isGap(s))
    const latestCheck = [...available].reverse().find(s => s.basis === 'independent'
      && (s.outcome === 'fail' || (s.outcome === 'pass' && s.buildRevision !== 'unreported' && build.revision !== 'unidentified')))
    const currentAvailable = latestCheck ? available.slice(available.indexOf(latestCheck)) : available
    const exception = [...currentAvailable].reverse().find(s => s.outcome === 'waived' || s.outcome === 'blocked')
    if (exception) {
      return {
        criterion_id: cid,
        state: exception.waiver ? 'waived' : 'blocked',
        basis: exception.basis,
        verifier: exception.verifier,
        checked_at: exception.capturedAt,
        evidence_ids: [exception.evidenceId],
        note: exception.note,
        ...(exception.waiver ? { waiver: exception.waiver } : {}),
      }
    }

    if (latestCheck?.outcome === 'fail') {
      return {
        criterion_id: cid,
        state: 'fail',
        basis: 'independent',
        verifier: latestCheck.verifier,
        checked_at: latestCheck.capturedAt,
        evidence_ids: [latestCheck.evidenceId],
        note: latestCheck.note,
      }
    }

    const reportedFail = [...currentAvailable].reverse().find(s => s.outcome === 'fail')
    if (reportedFail) {
      return {
        criterion_id: cid,
        state: 'fail',
        basis: 'reported',
        verifier: reportedFail.verifier,
        checked_at: reportedFail.capturedAt,
        evidence_ids: [reportedFail.evidenceId],
        note: reportedFail.note,
      }
    }

    const substituteSignal = [...currentAvailable].reverse().find(s => s.outcome === 'substitute')
    if (substituteSignal) {
      return {
        criterion_id: cid,
        state: 'substitute',
        basis: substituteSignal.basis,
        verifier: substituteSignal.verifier,
        checked_at: substituteSignal.capturedAt,
        evidence_ids: [substituteSignal.evidenceId],
        note: substituteSignal.note,
      }
    }

    const gaps = activeSignals.filter(isGap).filter(s =>
      criterion.owner_reserved !== null || !latestCheck || s.capturedAt >= latestCheck.capturedAt)
    if (gaps.length) {
      const latest = gaps.at(-1)!
      return {
        criterion_id: cid,
        state: latest.outcome,
        basis: latest.basis,
        verifier: latest.verifier,
        checked_at: latest.capturedAt,
        evidence_ids: gaps.map(s => s.evidenceId),
        note: latest.accessReason ?? latest.note,
      }
    }

    if (criterion.owner_reserved !== null && currentAvailable.length > 0) {
      const latest = currentAvailable.at(-1)!
      return {
        criterion_id: cid,
        state: 'unknown',
        basis: latest.basis,
        verifier: latest.verifier,
        checked_at: latest.capturedAt,
        evidence_ids: currentAvailable.map(s => s.evidenceId),
        note: `Evidence captured; final judgment reserved solely for owner: ${criterion.owner_reserved}`,
      }
    }

    const decidedPass = (
      finding: ReviewFinding,
      deciding: ParsedSignal,
      allowed: ParsedSignal[],
      seen: ParsedSignal[],
      reported: boolean,
    ): ReviewFinding => {
      const marked = (signal: ParsedSignal) => signal.unconfirmedPassIds?.includes(cid) === true
      if (!marked(deciding)) return finding
      const clear = [...allowed].reverse().find(signal => {
        if (marked(signal)) return false
        const at = seen.indexOf(signal)
        return at >= 0 && !seen.slice(at + 1).some(later => later.outcome === 'fail')
      })
      if (clear) {
        return {
          criterion_id: cid,
          state: 'pass',
          basis: clear.basis,
          verifier: clear.verifier,
          checked_at: clear.capturedAt,
          evidence_ids: [clear.evidenceId],
          note: reported ? `Worker reported pass (not yet independently verified): ${clear.note}` : clear.note,
        }
      }
      return {
        ...finding,
        state: 'unknown',
        note: 'The text does not say clearly which requirement passed.',
      }
    }

    if (latestCheck?.outcome === 'pass') {
      return decidedPass({
        criterion_id: cid,
        state: 'pass',
        basis: 'independent',
        verifier: latestCheck.verifier,
        checked_at: latestCheck.capturedAt,
        evidence_ids: [latestCheck.evidenceId],
        note: latestCheck.note,
      }, latestCheck, available.filter(signal => signal.basis === 'independent'
        && signal.outcome === 'pass' && signal.buildRevision !== 'unreported' && build.revision !== 'unidentified'),
      available, false)
    }

    const reportedPass = [...currentAvailable].reverse().find(s => s.basis === 'reported' && s.outcome === 'pass' && s.buildRevision !== 'unreported')
    if (reportedPass) {
      return decidedPass({
        criterion_id: cid,
        state: 'pass',
        basis: 'reported',
        verifier: reportedPass.verifier,
        checked_at: reportedPass.capturedAt,
        evidence_ids: [reportedPass.evidenceId],
        note: `Worker reported pass (not yet independently verified): ${reportedPass.note}`,
      }, reportedPass, currentAvailable.filter(signal => signal.basis === 'reported'
        && signal.outcome === 'pass' && signal.buildRevision !== 'unreported'), currentAvailable, true)
    }

    if (currentAvailable.length > 0) {
      const latest = currentAvailable.at(-1)!
      return {
        criterion_id: cid,
        state: 'unknown',
        basis: latest.basis,
        verifier: latest.verifier,
        checked_at: latest.capturedAt,
        evidence_ids: currentAvailable.map(s => s.evidenceId),
        note: `Available evidence requires independent evaluation for ${cid}: ${latest.note}`,
      }
    }

    if (input.attachments.status !== 'available') {
      return {
        criterion_id: cid,
        state: 'unknown',
        basis: 'independent',
        verifier: 'inspector:assembler',
        checked_at: assembledAt,
        evidence_ids: [],
        note: `Attachments not readable yet (${input.attachments.reason}); cannot mark proof missing.`,
      }
    }

    if (!input.comments.complete) {
      return {
        criterion_id: cid,
        state: 'unknown',
        basis: 'independent',
        verifier: 'inspector:assembler',
        checked_at: assembledAt,
        evidence_ids: [],
        note: input.comments.truncated_reason
          ? `Comment history incomplete (${input.comments.truncated_reason}); proof status unknown.`
          : 'Comment history was truncated; proof status is unknown.',
      }
    }

    return {
      criterion_id: cid,
      state: 'missing',
      basis: 'independent',
      verifier: 'inspector:assembler',
      checked_at: assembledAt,
      evidence_ids: [],
      note: !validCriteria.size ? criterion.outcome.expect : `No matching proof for ${cid} was found in comments or attachments.`,
    }
  })

  const draftPacket: ReviewPacket = {
    schema: REVIEW_PACKET_SCHEMA,
    card_key: clampLabel(input.card.key),
    card_title: input.card.title.trim() || input.card.key,
    review_cycle_id: cycle.id,
    ...(submissionEvidenceId && { submission_evidence_id: submissionEvidenceId }),
    contract_version: input.contract?.hash ?? input.contract?.version ?? null,
    build,
    packet_version: 'pkt-pending',
    assembled_at: assembledAt,
    import_kind: importKind,
    design_context: packetDesign(input),
    related_cards: relatedCards,
    plan,
    evidence,
    findings,
    recommendation: {
      action: 'gathering',
      destination: null,
      eligible: false,
      blockers: ['Pending recommendation calculation'],
      remaining_question: null,
      intent: `Assemble evidence for ${input.card.key}.`,
      unmet_criterion_ids: plan.map(c => c.criterion_id),
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: input.evidence_requests ?? [],
  }

  const unmet = unmetCriteria(draftPacket).map(c => c.criterion_id)
  const hasReleaseChecks = plan.some(c => c.release_checks.length > 0)
  const acceptDestination = hasReleaseChecks ? 'Waiting for Prod Release' : 'Done'
  const recommendation = computeRecommendation(draftPacket, unmet, acceptDestination, input.comments.complete, input.attachments)
  draftPacket.recommendation = recommendation

  const digestInput = JSON.stringify({
    card_key: draftPacket.card_key,
    review_cycle_id: draftPacket.review_cycle_id,
    contract_version: draftPacket.contract_version,
    // A legacy card can change its requirements without a contract hash.
    inferred_design: draftPacket.design_context?.original.inferred ? draftPacket.design_context : undefined,
    build_revision: draftPacket.build.revision,
    plan: draftPacket.plan,
    status: input.card.status,
    comments_complete: input.comments.complete,
    attachment_status: input.attachments.status,
    findings: draftPacket.findings.map(f => [f.criterion_id, f.state, f.basis, f.evidence_ids, f.note]),
    evidence: draftPacket.evidence.map(e => [e.evidence_id, e.access.status, e.build_revision, e.observation, e.media]),
  })
  draftPacket.packet_version = `pkt-${createHash('sha256').update(digestInput).digest('hex').slice(0, 12)}`

  // Outside the version: a new comment makes a result outdated, not the packet a different one.
  // Notes written for an owner action in TinSnips are not new information.
  const comment_marks = input.comments.items
    .filter(comment => !/^(?:Accept Final|Accept Review|Reject Review) via Tin Star \(tinsnips-owner:/.test(comment.body)
      && !/\nvia Tin Star \(tinsnips-owner:[^)]+\)\s*$/.test(comment.body.trim()))
    .map(comment => ({ id: comment.id, at: comment.created_at,
      hash: createHash('sha256').update(comment.body.replace(/[\s*_`]+/g, '')).digest('hex').slice(0, 12) }))

  // Annotate non-schema diagnostic coverage so downstream readers and reports
  // can tell why attachments or comments were incomplete without changing ReviewPacket.
  const enriched = {
    ...draftPacket,
    comment_marks,
    hold_comments: input.comments.items.filter(item => /\b(?:blocked|blocker|hold|unblocked)\b/i.test(item.body))
      .map(item => ({ captured_at: item.created_at, observation: item.body })),
    coverage_notes: {
      comments_complete: input.comments.complete,
      ...(input.comments.truncated_reason ? { comments_reason: input.comments.truncated_reason } : {}),
      attachments_status: input.attachments.status,
      ...(input.attachments.status !== 'available' ? { attachments_reason: input.attachments.reason } : {}),
    },
  }
  const validated = reviewPacketSchema.parse(jiraWorkReadback(enriched))
  // Double-check shared helper consistency
  if (validated.recommendation.eligible && !isPacketEligibleForBatch(validated)) {
    validated.recommendation.eligible = false
  }
  return validated
}

function computeRecommendation(
  packet: ReviewPacket,
  unmetIds: string[],
  acceptDestination: string,
  commentsComplete: boolean,
  attachments: AttachmentReadState,
): ReviewRecommendation {
  const failed = packet.findings.filter(f => f.state === 'fail')
  if (failed.length > 0) {
    return {
      action: 'return',
      destination: 'Queued',
      eligible: false,
      blockers: failed.map(f => `${f.criterion_id} failed: ${f.note.slice(0, 200)}`),
      remaining_question: `Return ${packet.card_key} to Queued for failing ${failed.map(f => f.criterion_id).join(', ')}?`,
      intent: `Return ${packet.card_key} because ${failed.map(f => f.criterion_id).join(', ')} failed verification.`,
      unmet_criterion_ids: unmetIds,
    }
  }

  const gatheringStates = new Set<FindingState>(['missing', 'not_generated', 'inaccessible', 'stale', 'blocked'])
  const gatheringFindings = packet.findings.filter(f => {
    if (gatheringStates.has(f.state)) return true
    if (f.state === 'pass' && f.basis === 'reported') return true
    if (f.state === 'unknown') {
      const criterion = packet.plan.find(c => c.criterion_id === f.criterion_id)
      return criterion?.owner_reserved === null
    }
    return false
  })

  if (!commentsComplete || attachments.status !== 'available' || gatheringFindings.length > 0) {
    const blockers = [
      ...(!commentsComplete ? ['Comment history was truncated; full comment pagination required'] : []),
      ...(attachments.status !== 'available' ? [`Attachments: ${attachments.reason}`] : []),
      ...gatheringFindings.map(f => `${f.criterion_id} (${f.state}${f.state === 'pass' ? '/reported-only' : ''}): ${f.note.slice(0, 180)}`),
    ]
    return {
      action: 'gathering',
      destination: null,
      eligible: false,
      blockers: blockers.length ? blockers : ['Evidence gathering incomplete'],
      remaining_question: `Collect missing, inaccessible, stale, or independent proof for ${unmetIds.join(', ') || packet.card_key}.`,
      intent: `Gather remaining proof for ${packet.card_key} before owner review.`,
      unmet_criterion_ids: unmetIds,
    }
  }

  const ownerOnlyFindings = packet.findings.filter(f => {
    const criterion = packet.plan.find(c => c.criterion_id === f.criterion_id)
    return criterion?.owner_reserved !== null || f.state === 'waived' || f.state === 'substitute'
  })

  if (unmetIds.length > 0 || ownerOnlyFindings.length > 0) {
    const blockers = ownerOnlyFindings.map(f => {
      const criterion = packet.plan.find(c => c.criterion_id === f.criterion_id)
      return criterion?.owner_reserved
        ? `${f.criterion_id} requires owner judgment: ${criterion.owner_reserved}`
        : `${f.criterion_id} is ${f.state}: ${f.note.slice(0, 180)}`
    })
    return {
      action: 'needs_owner',
      destination: acceptDestination,
      eligible: false,
      blockers: blockers.length ? blockers : [`Owner decision needed for ${unmetIds.join(', ')}`],
      remaining_question: `Does ${packet.card_key} meet owner-reserved or waived checks (${unmetIds.join(', ')}) for ${acceptDestination}?`,
      intent: `Review owner-reserved or exception checks on ${packet.card_key} before accepting to ${acceptDestination}.`,
      unmet_criterion_ids: unmetIds,
    }
  }

  const openRequests = packet.evidence_requests.filter(req => req.state === 'open' || req.state === 'blocked')
  if (openRequests.length > 0) {
    return {
      action: 'gathering',
      destination: null,
      eligible: false,
      blockers: openRequests.map(req => `Evidence request ${req.request_id} is ${req.state}`),
      remaining_question: openRequests[0]!.text,
      intent: `Wait for open evidence requests on ${packet.card_key} to be answered.`,
      unmet_criterion_ids: unmetIds,
    }
  }

  return {
    action: 'accept',
    destination: acceptDestination,
    eligible: true,
    blockers: [],
    remaining_question: null,
    intent: `All criteria for ${packet.card_key} have fresh independent passing proof for ${acceptDestination}.`,
    unmet_criterion_ids: [],
  }
}

export interface QueueReportEntryInput {
  card_key: string
  card_title: string
  packet?: ReviewPacket
  error?: string | null
}

export interface BuildQueueReportInput {
  snapshot_id: string
  taken_at?: string
  expected: number | null
  paging_complete: boolean
  paging_reason?: string | null
  entries: QueueReportEntryInput[]
}

function classifyPacketReadStatus(packet: ReviewPacket) {
  const coverage = packet.coverage_notes as {
    comments_complete: boolean
    comments_reason?: string
    attachments_status: string
    attachments_reason?: string
  } | undefined
  const gaps: string[] = []
  if (coverage?.comments_complete === false) gaps.push(coverage.comments_reason ?? 'Comments truncated')
  if (coverage && coverage.attachments_status !== 'available') {
    gaps.push(`Attachments unknown: ${coverage.attachments_reason ?? 'not readable yet'}`)
  }
  const found = packet.evidence.some(e => e.access.status === 'available')
  const inaccessible = packet.evidence.some(e => e.access.status === 'inaccessible')
    || packet.findings.some(f => f.state === 'inaccessible')
  const stale = packet.findings.some(f => f.state === 'stale')
  const incomplete = (!found && !inaccessible && !stale) || gaps.length > 0 || packet.findings.some(f =>
    ['missing', 'not_generated', 'blocked', 'substitute', 'waived'].includes(f.state)
    || (f.state === 'pass' && f.basis === 'reported')
    || (f.state === 'unknown' && packet.plan.find(c => c.criterion_id === f.criterion_id)?.owner_reserved === null))
  const read_status: QueueReportCard['read_status'] = stale ? 'stale' : inaccessible ? 'inaccessible'
    : incomplete ? 'incomplete' : 'found'
  const details = [
    ...gaps,
    ...packet.evidence.filter(e => e.access.status === 'inaccessible').map(e => e.access.reason),
    ...packet.findings.filter(f => f.state !== 'pass' || f.basis === 'reported').map(f => `${f.criterion_id} ${f.state}: ${f.note}`),
  ]
  return { found, inaccessible, stale, incomplete, read_status, gaps, error: details.join('; ').slice(0, 1000) || null }
}

/** Build a `QueueReport` with explicit coverage and per-card read counts. */
export function buildQueueReport(input: BuildQueueReportInput): QueueReport {
  const takenAt = normalizeIsoDateTime(input.taken_at, new Date().toISOString())
  const seen = new Set<string>()
  const cards: QueueReportCard[] = []
  const counts = { found: 0, inaccessible: 0, incomplete: 0, stale: 0, failed: 0 }
  const gaps: string[] = []

  for (const entry of input.entries) {
    if (seen.has(entry.card_key)) continue
    seen.add(entry.card_key)

    if (!entry.packet) {
      counts.failed++
      cards.push({
        card_key: clampLabel(entry.card_key),
        card_title: entry.card_title.trim() || entry.card_key,
        review_cycle_id: null,
        packet_version: null,
        build_revision: null,
        read_status: 'failed',
        recommended_action: null,
        destination: null,
        eligible: false,
        unmet_count: 0,
        error: entry.error?.trim() || 'Card read failed',
      })
      continue
    }

    const status = classifyPacketReadStatus(entry.packet)
    const { read_status, error } = status
    for (const key of ['found', 'inaccessible', 'incomplete', 'stale'] as const) {
      if (status[key]) counts[key]++
    }
    if (status.gaps.length) gaps.push(`${entry.packet.card_key}: ${status.gaps.join('; ')}`)
    cards.push({
      card_key: entry.packet.card_key,
      card_title: entry.packet.card_title,
      review_cycle_id: entry.packet.review_cycle_id,
      packet_version: entry.packet.packet_version,
      build_revision: entry.packet.build.revision,
      read_status,
      recommended_action: entry.packet.recommendation.action,
      destination: entry.packet.recommendation.destination,
      eligible: read_status === 'found' && entry.packet.recommendation.eligible,
      unmet_count: entry.packet.recommendation.unmet_criterion_ids.length,
      error,
    })
  }

  const read = cards.length
  const shortfall = input.expected !== null && read < input.expected
  const complete = !gaps.length && input.paging_complete && counts.failed === 0 && !shortfall
  const coverageReason = complete
    ? null
    : [
      input.paging_reason,
      ...gaps,
      shortfall ? `Read ${read} of ${input.expected} expected cards` : null,
      counts.failed > 0 ? `${counts.failed} card read(s) failed` : null,
    ].filter(Boolean).join('; ') || 'Incomplete queue coverage'

  return queueReportSchema.parse(jiraWorkReadback({
    snapshot_id: clampLabel(input.snapshot_id),
    taken_at: takenAt,
    coverage: {
      complete,
      expected: input.expected,
      read,
      reason: coverageReason?.slice(0, 12000) ?? null,
    },
    counts,
    cards,
  }))
}

/** Render a concise plain-text Markdown summary with counts first and one short line per card. */
export function formatQueueReportMarkdown(report: QueueReport): string {
  const { counts, coverage } = report
  const lines = [
    `# Review Queue Report (${report.snapshot_id})`,
    `Counts: found=${counts.found} inaccessible=${counts.inaccessible} incomplete=${counts.incomplete} stale=${counts.stale} failed=${counts.failed}`,
    `Coverage: complete=${coverage.complete} read=${coverage.read} expected=${coverage.expected ?? 'unknown'}${coverage.reason ? ` reason="${coverage.reason}"` : ''}`,
    `Taken at: ${report.taken_at}`,
    '',
  ]
  for (const card of report.cards) {
    const detail = card.error ? ` | ${card.error.replace(/\s+/g, ' ').slice(0, 140)}` : ''
    lines.push(
      `${card.card_key} | ${card.read_status} | action=${card.recommended_action ?? 'none'} | build=${card.build_revision ?? 'none'} | unmet=${card.unmet_count} | ${card.card_title.replace(/\s+/g, ' ').slice(0, 80)}${detail}`,
    )
  }
  return `${lines.join('\n')}\n`
}
