import { createHash } from 'node:crypto'
import {
  REVIEW_PACKET_SCHEMA,
  isEvidenceStaleForBuild,
  isPacketEligibleForBatch,
  queueReportSchema,
  reviewPacketSchema,
  unmetCriteria,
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
  outcome?: 'pass' | 'fail' | 'blocked' | 'substitute'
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
  verification_plan?: VerificationPlan | null
  changed_criterion_ids?: string[]
  acceptance_criteria?: string[]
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
const CRITERION_ID_PATTERN = /\bAC-\d{1,4}\b/gi
const CONTRACT_ATTACHMENT_PATTERN = /^tinstar-contract-[a-f0-9-]+\.json$/i
const ATTACHED_COMMENT_PATTERN = /^Attached\s+(.+?)\s+\((\d+)\s+bytes\)\s+via\s+Tin\s+Star\s+\(([^)]+)\)\s+\[Jira attachment (\d+)\]/m
const WAIVER_PATTERN = /\bwaive(?:d|r)?\b[:\s-]*(.*)$/im
const SHA_PATTERN = /\b(?:build|rev(?:ision)?|sha|commit|head)\s*[:=]\s*([A-Za-z0-9._-]{4,64})\b/i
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

function extractCriterionIds(text: string, validIds: ReadonlySet<string>): string[] {
  const found: string[] = []
  for (const match of text.match(CRITERION_ID_PATTERN) ?? []) {
    const upper = match.toUpperCase()
    if (validIds.has(upper) && !found.includes(upper)) found.push(upper)
  }
  return found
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

const NON_BUILD_TOKENS = new Set([
  'pass', 'passed', 'fail', 'failed', 'ok', 'true', 'false', 'none', 'null',
  'unknown', 'ready', 'done', 'error', 'skipped', 'pending', 'verified', 'open',
])

function isPlausibleBuildToken(token: string): boolean {
  const lower = token.toLowerCase()
  if (NON_BUILD_TOKENS.has(lower)) return false
  return /\d/.test(token) || /^[a-f0-9]{7,40}$/i.test(token) || /^v?\d+\.\d+/i.test(token)
}

function inferBuildFromText(text: string): { revision: string | null; url: string | null } {
  const sha = SHA_PATTERN.exec(text)?.[1] ?? null
  const pr = PR_URL_PATTERN.exec(text)?.[0] ?? null
  const safePr = safeHttpOrRelativeUrl(pr)
  if (sha && isPlausibleBuildToken(sha)) return { revision: clampLabel(sha), url: safePr }
  const bareHex = /\b([a-f0-9]{7,40})\b/.exec(text)
  if (bareHex && (/\b(?:commit|sha|head|merged|build|deployed)\b/i.test(text) || safePr)) {
    return { revision: bareHex[1]!, url: safePr }
  }
  return { revision: null, url: safePr }
}

function inferPlanFromCard(card: AssembleReviewPacketInput['card'], contract?: InspectorContractInput | null): PlanCriterion[] {
  if (contract?.verification_plan) {
    return contract.verification_plan.criteria.map(criterion => ({
      criterion_id: criterion.criterion_id,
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

  const fromAcceptance = (contract?.acceptance_criteria ?? [])
    .map(line => line.trim())
    .filter(Boolean)

  const lines = fromAcceptance.length
    ? fromAcceptance
    : (card.description ?? '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => /^(?:[-*•]|\d+[.)]|\[[ xX]\]|AC-\d+)/i.test(line))
      .map(line => line.replace(/^(?:[-*•]|\d+[.)]|\[[ xX]\])\s*/, '').trim())
      .filter(Boolean)

  const rawCriteria = lines.length ? lines.slice(0, 20) : [card.title.trim()]
  const reviewer = clampLabel(card.assignee ? `owner:${card.assignee}` : 'owner:review')
  return rawCriteria.map((text, index) => {
    const idMatch = /^(AC-\d+)\b[:\s-]*(.*)$/i.exec(text)
    const criterionId = idMatch ? idMatch[1]!.toUpperCase() : `AC-${String(index + 1).padStart(2, '0')}`
    const body = (idMatch?.[2]?.trim() || text).slice(0, 12000)
    return {
      criterion_id: criterionId,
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

function resolveReviewCycleId(input: AssembleReviewPacketInput, fallbackTimestamp: string): string {
  const reviewEntries = (input.status_history ?? [])
    .filter(change => change.to === 'Ready for Review' || change.to === 'Review')
  const latest = reviewEntries.at(-1)
  if (latest) {
    const suffix = latest.entry_id ? latest.entry_id : normalizeIsoDateTime(latest.occurred_at, fallbackTimestamp)
    return clampLabel(`rc-${input.card.key}-${suffix}`)
  }
  const submitComment = [...input.comments.items]
    .reverse()
    .find(comment => /\bSubmit for Review\b/i.test(comment.body))
  if (submitComment) {
    return clampLabel(`rc-${input.card.key}-c${submitComment.id}`)
  }
  return clampLabel(`rc-${input.card.key}-current`)
}

function resolveBuild(
  input: AssembleReviewPacketInput,
  plan: readonly PlanCriterion[],
): ReviewBuild {
  if (input.build) return input.build
  const sortedComments = [...input.comments.items].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  for (const comment of sortedComments) {
    if (comment.build_revision) {
      return {
        kind: 'deliverable',
        revision: clampLabel(comment.build_revision),
        url: safeHttpOrRelativeUrl(extractUrls(comment.body)[0]) ?? safeHttpOrRelativeUrl(input.card.url),
      }
    }
    const inferred = inferBuildFromText(comment.body)
    if (inferred.revision) {
      return {
        kind: inferred.url ? 'pr' : 'deliverable',
        revision: inferred.revision,
        url: inferred.url ?? safeHttpOrRelativeUrl(input.card.url),
      }
    }
  }
  const planBuild = input.contract?.verification_plan?.criteria.find(c => c.setup.build)?.setup.build
  if (planBuild) {
    return {
      kind: 'planned',
      revision: clampLabel(planBuild),
      url: safeHttpOrRelativeUrl(input.card.url),
    }
  }
  for (const criterion of plan) {
    const maybeBuild = (criterion.setup as { build?: unknown }).build
    if (typeof maybeBuild === 'string' && maybeBuild.trim()) {
      return {
        kind: 'planned',
        revision: clampLabel(maybeBuild),
        url: safeHttpOrRelativeUrl(input.card.url),
      }
    }
  }
  const fromDesc = inferBuildFromText(input.card.description ?? '')
  return {
    kind: fromDesc.url ? 'pr' : 'card',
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

function isProofBearingComment(comment: InspectorComment): boolean {
  if (comment.kind && comment.kind !== 'note') return true
  if (isRoutineStatusComment(comment.body)) return false
  if (ATTACHED_COMMENT_PATTERN.test(comment.body)) return true
  if (/\b(?:Submit for Review|Verification|Verified|Test(?:s)?\s+pass|Tests?\s+fail|FAIL|PASS|waive|screenshot|evidence|proof)\b/i.test(comment.body)) {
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
  evidenceId: string
  criterionIds: string[]
  basis: FindingBasis
  outcome: 'pass' | 'fail' | 'blocked' | 'substitute' | 'waived' | 'inaccessible' | 'info'
  verifier: string
  capturedAt: string
  buildRevision: string
  note: string
  waiver?: FindingWaiver
  accessStatus: 'available' | 'inaccessible'
  accessReason: string | null
}

/**
 * Assemble a `tinstar.review-packet.v1` record from card metadata, contract/plan,
 * paginated comments, and attachments. Pure over already-read data; never mutates
 * cards or approves reviews.
 */
export function assembleReviewPacket(input: AssembleReviewPacketInput): ReviewPacket {
  const assembledAt = normalizeIsoDateTime(input.assembled_at, new Date().toISOString())
  const fallbackTime = normalizeIsoDateTime(input.card.updated_at, assembledAt)
  const importKind = input.contract?.verification_plan ? 'live' : 'inferred'
  const plan = inferPlanFromCard(input.card, input.contract)
  const validCriteria = new Set(plan.map(criterion => criterion.criterion_id))
  const singleCriterionId = plan.length === 1 ? plan[0]!.criterion_id : null
  const build = resolveBuild(input, plan)
  const reviewCycleId = resolveReviewCycleId(input, fallbackTime)
  const changedCriteria = new Set(input.contract?.changed_criterion_ids ?? [])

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

  const attachmentProvenanceCriteria = new Map<string, string[]>()
  const evidence: EvidenceItem[] = []
  const signals: ParsedSignal[] = []
  const seenEvidenceIds = new Set<string>()
  const pushEvidence = (item: EvidenceItem) => {
    if (seenEvidenceIds.has(item.evidence_id)) return
    seenEvidenceIds.add(item.evidence_id)
    evidence.push(item)
  }

  for (const comment of input.comments.items) {
    const capturedAt = normalizeIsoDateTime(comment.created_at, fallbackTime)
    const attachedMatch = ATTACHED_COMMENT_PATTERN.exec(comment.body)
    const explicitCriteria = comment.criterion_ids?.filter(id => validCriteria.has(id))
    const textCriteria = extractCriterionIds(comment.body, validCriteria)
    const criterionIds = explicitCriteria?.length
      ? explicitCriteria
      : textCriteria.length
        ? textCriteria
        : isProofBearingComment(comment)
          ? (singleCriterionId ? [singleCriterionId] : plan.map(c => c.criterion_id))
          : []

    if (attachedMatch) {
      const attachmentId = attachedMatch[4]!
      attachmentProvenanceCriteria.set(attachmentId, criterionIds)
      if (input.attachments.status === 'available') {
        // The actual attachment inventory carries this attachment cleanly below.
        continue
      }
    }

    if (!isProofBearingComment(comment)) continue

    const independent = isIndependentComment(comment)
    const basis: FindingBasis = independent ? 'independent' : 'reported'
    const urls = extractUrls(comment.body)
    const inferredBuild = inferBuildFromText(comment.body)
    const commentBuild = comment.build_revision
      ? clampLabel(comment.build_revision)
      : inferredBuild.revision ?? (/\bSubmit for Review\b/i.test(comment.body) && build.revision !== 'unidentified'
        ? build.revision
        : 'unreported')
    const environment = clampLabel(comment.environment ?? inferEnvironment(comment.body))
    const role = clampLabel(comment.role ?? (independent ? 'independent-reviewer' : comment.kind === 'waiver' ? 'owner' : 'worker'))
    const reportedBy = clampLabel(
      comment.verifier
      ?? comment.author
      ?? comment.author_id
      ?? (independent ? 'inspector:review' : 'worker:reported'),
    )
    const isAttachmentRef = Boolean(attachedMatch)
    const accessInaccessible = comment.access_status === 'inaccessible'
      || (isAttachmentRef && input.attachments.status !== 'available')
      || /\b(?:HTTP\s*40[13]|inaccessible|access\s+denied)\b/i.test(comment.body)
    const accessReason = comment.access_status === 'inaccessible'
      ? (comment.access_reason ?? 'Evidence link or attachment was inaccessible')
      : isAttachmentRef && input.attachments.status !== 'available'
        ? input.attachments.reason
        : /\b(?:HTTP\s*40[13]|inaccessible|access\s+denied)\b/i.test(comment.body)
          ? 'Referenced evidence reported inaccessible'
          : null

    const media: EvidenceMedia[] = urls.map(url => ({
      kind: PR_URL_PATTERN.test(url) ? 'pr' : 'link',
      url,
      caption: comment.body.split(/\r?\n/)[0]!.slice(0, 300),
    }))
    if (attachedMatch && media.length === 0) {
      media.push({
        kind: 'attachment',
        url: null,
        caption: `${attachedMatch[1]} (${attachedMatch[2]} bytes)`,
      })
    }

    const evidenceId = clampLabel(`comment-${comment.id}`)
    const cardUrl = safeHttpOrRelativeUrl(input.card.url)
    pushEvidence({
      evidence_id: evidenceId,
      criterion_ids: criterionIds,
      source: {
        kind: isAttachmentRef ? 'jira_attachment' : 'jira_comment',
        id: attachedMatch?.[4] ?? comment.id,
        url: cardUrl ? safeHttpOrRelativeUrl(`${cardUrl}?focusedCommentId=${encodeURIComponent(comment.id)}`) : null,
      },
      captured_at: capturedAt,
      environment,
      role,
      build_revision: commentBuild,
      reported_by: reportedBy,
      access: accessInaccessible
        ? { status: 'inaccessible', reason: accessReason ?? 'Inaccessible evidence' }
        : { status: 'available', reason: null },
      media,
    })

    let outcome: ParsedSignal['outcome'] = 'info'
    let waiver: FindingWaiver | undefined
    if (comment.kind === 'waiver' && comment.waiver) {
      outcome = 'waived'
      waiver = comment.waiver
    } else if (comment.kind === 'waiver' || WAIVER_PATTERN.test(comment.body)) {
      const scopeMatch = WAIVER_PATTERN.exec(comment.body)?.[1]?.trim()
      if (scopeMatch) {
        outcome = 'waived'
        waiver = {
          source: clampLabel(`${reportedBy} (comment ${comment.id})`),
          scope: scopeMatch.slice(0, 1000),
        }
      }
    } else if (accessInaccessible) {
      outcome = 'inaccessible'
    } else if (comment.outcome === 'blocked' || comment.kind === 'blocker') {
      outcome = 'blocked'
    } else if (comment.outcome === 'substitute' || comment.kind === 'substitute' || /\b(?:substitute\s+evidence|simulation\s+only)\b/i.test(comment.body)) {
      outcome = 'substitute'
    } else if (
      comment.outcome === 'fail'
      || /^\s*(?:status|result|outcome|check|test|verification)\s*[:=-]\s*(?:fail|failed)\b/im.test(comment.body)
      || (/\b(?:tests?\s+failed|check\s+failed|verification\s+failed|failed\s+with)\b/i.test(comment.body)
        && !/\b(?:0|zero|no)\s+(?:tests?\s+)?failed\b/i.test(comment.body))
    ) {
      outcome = 'fail'
    } else if (comment.outcome === 'pass' || /\b(?:PASS(?:ED)?|verified\s+correct|all\s+\d+\s+(?:tests?|checks?)\s+pass)\b/i.test(comment.body)) {
      outcome = 'pass'
    }

    signals.push({
      evidenceId,
      criterionIds,
      basis,
      outcome,
      verifier: reportedBy,
      capturedAt,
      buildRevision: commentBuild,
      note: comment.body.trim().slice(0, 1000),
      waiver,
      accessStatus: accessInaccessible ? 'inaccessible' : 'available',
      accessReason,
    })
  }

  if (input.attachments.status === 'available') {
    for (const att of input.attachments.items) {
      if (CONTRACT_ATTACHMENT_PATTERN.test(att.filename)) continue
      const capturedAt = normalizeIsoDateTime(att.created_at, fallbackTime)
      const fromText = att.content_text ? extractCriterionIds(att.content_text, validCriteria) : []
      const fromName = extractCriterionIds(att.filename, validCriteria)
      const fromProv = attachmentProvenanceCriteria.get(att.id) ?? []
      const explicit = att.criterion_ids?.filter(id => validCriteria.has(id)) ?? []
      const criterionIds = explicit.length
        ? explicit
        : fromText.length
          ? fromText
          : fromName.length
            ? fromName
            : fromProv.length
              ? fromProv
              : (singleCriterionId ? [singleCriterionId] : plan.map(c => c.criterion_id))
      const attUrl = safeHttpOrRelativeUrl(att.url)
        ?? safeHttpOrRelativeUrl(`/api/reconciliation/attachments?card_id=${encodeURIComponent(input.card.id)}&attachment_id=${encodeURIComponent(att.id)}`)
      const attBuild = clampLabel(att.build_revision ?? (att.content_text ? inferBuildFromText(att.content_text).revision ?? 'unreported' : 'unreported'))
      const environment = clampLabel(att.environment ?? (att.content_text ? inferEnvironment(att.content_text) : 'unspecified'))
      const role = clampLabel(att.role ?? (att.basis === 'independent' ? 'independent-reviewer' : 'worker'))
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

      let outcome: ParsedSignal['outcome'] = isAvailable ? 'info' : 'inaccessible'
      if (isAvailable) {
        if (att.outcome) outcome = att.outcome
        else if (att.content_text && /\b(?:FAIL(?:ED)?|error)\b/i.test(att.content_text)) outcome = 'fail'
        else if (att.content_text && /\b(?:PASS(?:ED)?|OK)\b/i.test(att.content_text)) outcome = 'pass'
      }
      signals.push({
        evidenceId,
        criterionIds,
        basis: att.basis ?? 'reported',
        outcome,
        verifier: reportedBy,
        capturedAt,
        buildRevision: attBuild,
        note: isAvailable
          ? `Attachment ${att.filename} (${att.size} bytes) available.`
          : `Attachment ${att.filename} inaccessible: ${att.access_reason ?? 'unavailable'}.`,
        accessStatus: isAvailable ? 'available' : 'inaccessible',
        accessReason: isAvailable ? null : (att.access_reason ?? 'Attachment inaccessible'),
      })
    }
  } else if (!signals.some(signal => signal.accessStatus === 'inaccessible')) {
    // Attachments could not be listed on the live server yet. Record an explicit
    // inaccessible inventory item so attachment gaps are never labeled missing.
    pushEvidence({
      evidence_id: 'att-inventory',
      criterion_ids: plan.map(c => c.criterion_id),
      source: { kind: 'jira_attachment', id: 'inventory', url: null },
      captured_at: assembledAt,
      environment: 'unspecified',
      role: 'reader',
      build_revision: build.revision,
      reported_by: 'inspector:reader',
      access: {
        status: 'inaccessible',
        reason: input.attachments.reason,
      },
      media: [],
    })
  }

  const findings: ReviewFinding[] = plan.map(criterion => {
    const cid = criterion.criterion_id
    const matchedSignals = signals.filter(s => s.criterionIds.includes(cid))
    const matchedEvidence = evidence.filter(ev => ev.criterion_ids.includes(cid) && ev.evidence_id !== 'att-inventory')
    const matchedEvidenceIds = matchedEvidence.map(ev => ev.evidence_id)

    if (changedCriteria.has(cid)) {
      return {
        criterion_id: cid,
        state: 'stale' as FindingState,
        basis: 'independent',
        verifier: 'inspector:assembler',
        checked_at: assembledAt,
        evidence_ids: matchedEvidenceIds,
        note: `Criterion ${cid} changed in the latest contract revision; prior evidence is marked stale.`,
      }
    }

    const waiverSignal = [...matchedSignals].reverse().find(s => s.outcome === 'waived' && s.waiver)
    if (waiverSignal?.waiver) {
      return {
        criterion_id: cid,
        state: 'waived',
        basis: waiverSignal.basis,
        verifier: waiverSignal.verifier,
        checked_at: waiverSignal.capturedAt,
        evidence_ids: [waiverSignal.evidenceId],
        note: waiverSignal.note,
        waiver: waiverSignal.waiver,
      }
    }

    const blockedSignal = [...matchedSignals].reverse().find(s => s.outcome === 'blocked')
    if (blockedSignal) {
      return {
        criterion_id: cid,
        state: 'blocked',
        basis: blockedSignal.basis,
        verifier: blockedSignal.verifier,
        checked_at: blockedSignal.capturedAt,
        evidence_ids: [blockedSignal.evidenceId],
        note: blockedSignal.note,
      }
    }

    const currentSignals = matchedSignals.filter(s =>
      build.revision === 'unidentified'
        ? s.buildRevision !== 'superseded'
        : !isEvidenceStaleForBuild({ build_revision: s.buildRevision }, build.revision),
    )

    // If evidence existed for this criterion on an older build, and no current build evidence exists, mark stale.
    if (matchedSignals.length > 0 && currentSignals.length === 0 && build.revision !== 'unidentified') {
      return {
        criterion_id: cid,
        state: 'stale',
        basis: 'independent',
        verifier: 'inspector:assembler',
        checked_at: assembledAt,
        evidence_ids: matchedEvidenceIds,
        note: `Existing evidence was captured on an older build (${matchedSignals.map(s => s.buildRevision).join(', ')}) replaced by ${build.revision}.`,
      }
    }

    const currentInaccessible = currentSignals.filter(s => s.accessStatus === 'inaccessible')
    const currentAvailable = currentSignals.filter(s => s.accessStatus === 'available')

    const independentFail = [...currentAvailable].reverse().find(s => s.basis === 'independent' && s.outcome === 'fail')
    if (independentFail) {
      return {
        criterion_id: cid,
        state: 'fail',
        basis: 'independent',
        verifier: independentFail.verifier,
        checked_at: independentFail.capturedAt,
        evidence_ids: [independentFail.evidenceId],
        note: independentFail.note,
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
    if (substituteSignal && !currentAvailable.some(s => s.basis === 'independent' && s.outcome === 'pass')) {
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

    const independentPass = [...currentAvailable].reverse().find(s => s.basis === 'independent' && s.outcome === 'pass')
    if (independentPass && build.revision !== 'unidentified') {
      return {
        criterion_id: cid,
        state: 'pass',
        basis: 'independent',
        verifier: independentPass.verifier,
        checked_at: independentPass.capturedAt,
        evidence_ids: [independentPass.evidenceId],
        note: independentPass.note,
      }
    }

    if (currentInaccessible.length > 0 && currentAvailable.length === 0) {
      const latest = currentInaccessible.at(-1)!
      return {
        criterion_id: cid,
        state: 'inaccessible',
        basis: 'independent',
        verifier: 'inspector:assembler',
        checked_at: assembledAt,
        evidence_ids: currentInaccessible.map(s => s.evidenceId),
        note: latest.accessReason ?? latest.note,
      }
    }

    const reportedPass = [...currentAvailable].reverse().find(s => s.basis === 'reported' && s.outcome === 'pass')
    if (reportedPass) {
      return {
        criterion_id: cid,
        state: 'pass',
        basis: 'reported',
        verifier: reportedPass.verifier,
        checked_at: reportedPass.capturedAt,
        evidence_ids: [reportedPass.evidenceId],
        note: `Worker reported pass (not yet independently verified): ${reportedPass.note}`,
      }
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
        state: 'inaccessible',
        basis: 'independent',
        verifier: 'inspector:assembler',
        checked_at: assembledAt,
        evidence_ids: seenEvidenceIds.has('att-inventory') ? ['att-inventory'] : matchedEvidenceIds,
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
      note: `No matching proof for ${cid} was found in comments or attachments.`,
    }
  })

  const draftPacket: ReviewPacket = {
    schema: REVIEW_PACKET_SCHEMA,
    card_key: clampLabel(input.card.key),
    card_title: input.card.title.trim() || input.card.key,
    review_cycle_id: reviewCycleId,
    contract_version: input.contract?.hash ?? input.contract?.version ?? null,
    build,
    packet_version: 'pkt-pending',
    assembled_at: assembledAt,
    import_kind: importKind,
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
    build_revision: draftPacket.build.revision,
    findings: draftPacket.findings.map(f => [f.criterion_id, f.state, f.basis, f.evidence_ids]),
    evidence: draftPacket.evidence.map(e => [e.evidence_id, e.access.status, e.build_revision]),
  })
  draftPacket.packet_version = `pkt-${createHash('sha256').update(digestInput).digest('hex').slice(0, 12)}`

  // Annotate non-schema diagnostic coverage so downstream readers and reports
  // can tell why attachments or comments were incomplete without changing ReviewPacket.
  const enriched = {
    ...draftPacket,
    coverage_notes: {
      comments_complete: input.comments.complete,
      ...(input.comments.truncated_reason ? { comments_reason: input.comments.truncated_reason } : {}),
      attachments_status: input.attachments.status,
      ...(input.attachments.status !== 'available' ? { attachments_reason: input.attachments.reason } : {}),
    },
  }
  const validated = reviewPacketSchema.parse(enriched)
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

  const gatheringStates = new Set<FindingState>(['missing', 'inaccessible', 'stale', 'blocked'])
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

function classifyPacketReadStatus(packet: ReviewPacket): {
  read_status: QueueReportCard['read_status']
  error: string | null
} {
  const coverageNotes = (packet as ReviewPacket & {
    coverage_notes?: {
      comments_complete?: boolean
      comments_reason?: string
      attachments_status?: string
      attachments_reason?: string
    }
  }).coverage_notes

  const stale = packet.findings.filter(f => f.state === 'stale')
  if (stale.length > 0) {
    return {
      read_status: 'stale',
      error: stale.map(f => `${f.criterion_id}: ${f.note}`).join('; ').slice(0, 1000),
    }
  }

  const inaccessible = packet.findings.filter(f => f.state === 'inaccessible')
  if (inaccessible.length > 0 || coverageNotes?.attachments_status === 'not_readable_yet' || coverageNotes?.attachments_status === 'unavailable') {
    const reason = inaccessible.length > 0
      ? inaccessible.map(f => `${f.criterion_id}: ${f.note}`).join('; ')
      : (coverageNotes?.attachments_reason ?? 'Attachments not readable yet')
    return {
      read_status: 'inaccessible',
      error: reason.slice(0, 1000),
    }
  }

  const incomplete = packet.findings.filter(f =>
    f.state === 'missing'
    || f.state === 'blocked'
    || f.state === 'substitute'
    || f.state === 'waived'
    || (f.state === 'pass' && f.basis === 'reported')
    || (f.state === 'unknown' && packet.plan.find(c => c.criterion_id === f.criterion_id)?.owner_reserved === null),
  )
  if (incomplete.length > 0 || coverageNotes?.comments_complete === false || (packet.import_kind === 'inferred' && packet.recommendation.unmet_criterion_ids.length > 0)) {
    const parts: string[] = []
    if (coverageNotes?.comments_complete === false) {
      parts.push(coverageNotes.comments_reason ?? 'Comments truncated')
    }
    if (incomplete.length > 0) {
      parts.push(incomplete.map(f => `${f.criterion_id}:${f.state}`).join(', '))
    } else if (packet.import_kind === 'inferred' && packet.recommendation.unmet_criterion_ids.length > 0) {
      parts.push('Inferred legacy criteria remain unmet')
    }
    return {
      read_status: 'incomplete',
      error: parts.length ? parts.join('; ').slice(0, 1000) : null,
    }
  }

  return { read_status: 'found', error: null }
}

/** Build a `QueueReport` with explicit coverage and per-card read counts. */
export function buildQueueReport(input: BuildQueueReportInput): QueueReport {
  const takenAt = normalizeIsoDateTime(input.taken_at, new Date().toISOString())
  const seen = new Set<string>()
  const cards: QueueReportCard[] = []

  for (const entry of input.entries) {
    if (seen.has(entry.card_key)) continue
    seen.add(entry.card_key)

    if (!entry.packet) {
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

    const { read_status, error } = classifyPacketReadStatus(entry.packet)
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

  const counts = {
    found: cards.filter(c => c.read_status === 'found').length,
    inaccessible: cards.filter(c => c.read_status === 'inaccessible').length,
    incomplete: cards.filter(c => c.read_status === 'incomplete').length,
    stale: cards.filter(c => c.read_status === 'stale').length,
    failed: cards.filter(c => c.read_status === 'failed').length,
  }

  const read = cards.length
  const shortfall = input.expected !== null && read < input.expected
  const complete = input.paging_complete && counts.failed === 0 && !shortfall
  const coverageReason = complete
    ? null
    : [
      input.paging_reason,
      shortfall ? `Read ${read} of ${input.expected} expected cards` : null,
      counts.failed > 0 ? `${counts.failed} card read(s) failed` : null,
    ].filter(Boolean).join('; ') || 'Incomplete queue coverage'

  return queueReportSchema.parse({
    snapshot_id: clampLabel(input.snapshot_id),
    taken_at: takenAt,
    coverage: {
      complete,
      expected: input.expected,
      read,
      reason: coverageReason,
    },
    counts,
    cards,
  })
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
