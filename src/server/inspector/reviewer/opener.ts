import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { evidenceItemSchema, type EvidenceItem, type ReviewPacket } from '../../../shared/reviewPacket'
import { cardProjects, normalizeCommentsChronological, reconstructReviewEpisodes } from './history'
import type { IndependentCheckHandler } from './runner'
import type {
  OpenedImageAttachment,
  RawCardLink,
  RawWorkCardRecord,
  RawWorkComment,
  UnavailableSourceNotice,
} from './types'

const execFileAsync = promisify(execFile)

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#][^\s)]*)?/g
const RUN_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)(?:\/job\/([1-9]\d*))?(?:[/?#][^\s)]*)?/g
const COMMENT_ID_RE = /\b(?:focusedCommentId|comment(?:Id)?)[\s:#=-]+([1-9]\d*)\b/gi

const FOLLOW_UP_STATEMENT_RE =
  /\b(?:follow[- ]?up|follow[- ]?on|moved?\s+to|tracked\s+(?:separately\s+)?(?:in|under|on|at|as)|split\s+(?:to|into|off(?:\s+to|\s+into)?)|separate\s+(?:card|ticket|issue)|superseded\s+by|replaced\s+by|deferred\s+to|handed\s+off\s+to|remains?\s+(?:with|in|on|under)|fixed\s+(?:in|under|on)|opened\s+(?:as|in|under)|filed\s+(?:as|in|under))\b/i
const WANTS_CARD_RE =
  /\b(?:(?:linked|related|parent|child|follow[- ]?up|follow[- ]?on|separate|other|another|referenced|blocking|blocked|prerequisite|named|mentioned)\s+(?:jira\s+)?(?:cards?|tickets?|issues?)|jira\s+(?:cards?|tickets?)|(?:open|read|inspect|fetch)\s+(?:the\s+)?(?:cards?|tickets?))\b/i
const WANTS_RUN_RE = /\b(?:actions?\s+runs?|workflow\s+runs?|github\s+(?:actions?\s+)?runs?|ci\s+runs?)\b/i
const WANTS_PICTURE_RE = /\b(?:pictures?|images?|screenshots?|photos?)\b/i

const MAX_PRS_PER_CARD = 3
const MAX_RUNS_PER_CARD = 4
const MAX_LINKED_CARDS = 6
const MAX_PICTURES_PER_CARD = 8
export const MAX_PICTURE_BYTES = 5 * 1024 * 1024
const GITHUB_READ_TIMEOUT_MS = 20_000
const ATTACHMENT_READ_TIMEOUT_MS = 20_000
const MAX_COMMENTS_PER_LINKED_CARD = 6
const MAX_BODY_CHARS = 3_000
const MAX_CHECKS_CHARS = 2_500
const MAX_CAPTION_CHARS = 4_000
const MAX_COMMENT_CHARS = 1_500
const CARD_UNAVAILABLE = 'Linked card unavailable via read-only get_work'
const NON_IMAGE_EXTENSIONS = /\.(?:txt|log|json|csv|md|pdf|zip|tar|gz|html|htm|xml|svg|yml|yaml)$/i
const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|webp)$/i

function clip(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return clean.slice(0, maxChars - 1) + '…'
}

function normalizeIsoTimestamp(value: string | null | undefined): string {
  if (value) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return new Date().toISOString()
}

function extractChangedFilesFromDiff(diffText: string): string[] {
  const files: string[] = []
  for (const line of diffText.split('\n')) {
    const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/)
    if (match?.[2] && !files.includes(match[2])) {
      files.push(match[2])
    }
  }
  return files
}

export interface PullReadbackResult {
  viewText: string
  checksText: string | null
  diffText: string | null
  changedFiles: string[]
}

export interface RunJobInfo {
  id: string
  name: string
  status: string
  conclusion: string | null
  steps?: Array<{ name: string; status: string; conclusion: string | null }>
}

export interface RunReadbackResult {
  runId: string
  workflowName: string | null
  displayTitle: string | null
  status: string
  conclusion: string | null
  headSha: string | null
  headBranch: string | null
  event: string | null
  url: string | null
  createdAt: string | null
  updatedAt: string | null
  jobs: RunJobInfo[]
}

export interface AttachmentMeta {
  id: string
  filename: string
  mime_type?: string
  size?: number
  created_at?: string | null
  author?: string | null
}

export interface AttachmentReader {
  list(cardId: string): Promise<AttachmentMeta[]>
  download(cardId: string, attachmentId: string, maxBytes: number): Promise<Uint8Array>
}

export type PullReader = (repo: string, prNumber: string) => Promise<PullReadbackResult>
export type RunReader = (repo: string, runId: string, jobId?: string | null) => Promise<RunReadbackResult>
export type JiraCardReader = (cardKey: string) => Promise<RawWorkCardRecord | null>

export function detectImageFormat(bytes: Uint8Array): { ext: 'png' | 'jpg' | 'webp'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' } | null {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { ext: 'png', mimeType: 'image/png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' }
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { ext: 'webp', mimeType: 'image/webp' }
  }
  return null
}

export function createHttpAttachmentReader(serverUrl: string, bearerToken?: string | null): AttachmentReader {
  const baseUrl = serverUrl.trim().replace(/\/+$/, '')
  const headers: Record<string, string> = {}
  if (bearerToken?.trim()) {
    headers.Authorization = `Bearer ${bearerToken.trim()}`
  }
  return {
    async list(cardId: string): Promise<AttachmentMeta[]> {
      const url = `${baseUrl}/api/reconciliation/attachments?card_id=${encodeURIComponent(cardId)}`
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(ATTACHMENT_READ_TIMEOUT_MS) })
      if (!res.ok) {
        throw new Error(`Attachment list request failed with HTTP ${res.status}`)
      }
      const json = await res.json() as {
        data?: { attachments?: AttachmentMeta[] }
        attachments?: AttachmentMeta[]
      }
      const list = json.data?.attachments ?? json.attachments
      if (!Array.isArray(list)) {
        throw new Error('Attachment list response missing attachments array')
      }
      return list
    },
    async download(cardId: string, attachmentId: string, maxBytes: number): Promise<Uint8Array> {
      const url = `${baseUrl}/api/reconciliation/attachments?card_id=${encodeURIComponent(cardId)}&attachment_id=${encodeURIComponent(attachmentId)}&max_bytes=${maxBytes}`
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(ATTACHMENT_READ_TIMEOUT_MS) })
      if (!res.ok) {
        throw new Error(`Attachment download failed with HTTP ${res.status}`)
      }
      const buf = new Uint8Array(await res.arrayBuffer())
      if (buf.byteLength > maxBytes) {
        throw new Error(`Attachment exceeds ${maxBytes} byte limit (${buf.byteLength} bytes)`)
      }
      return buf
    },
  }
}

export const defaultPullReader: PullReader = async (repo, prNumber) => {
  const [viewRes, checksRes, diffRes] = await Promise.allSettled([
    execFileAsync('gh-axi', ['pr', 'view', prNumber, '--repo', repo, '--full'], { timeout: GITHUB_READ_TIMEOUT_MS }),
    execFileAsync('gh-axi', ['pr', 'checks', prNumber, '--repo', repo], { timeout: GITHUB_READ_TIMEOUT_MS }),
    execFileAsync('gh-axi', ['pr', 'diff', prNumber, '--repo', repo], { timeout: GITHUB_READ_TIMEOUT_MS }),
  ])

  if (viewRes.status !== 'fulfilled') {
    throw viewRes.reason instanceof Error ? viewRes.reason : new Error(String(viewRes.reason))
  }

  const diffText = diffRes.status === 'fulfilled' ? clip(diffRes.value.stdout, MAX_CAPTION_CHARS) : null
  const changedFiles = diffRes.status === 'fulfilled' ? extractChangedFilesFromDiff(diffRes.value.stdout) : []
  const checksText = checksRes.status === 'fulfilled' ? clip(checksRes.value.stdout, MAX_CHECKS_CHARS) : null

  return {
    viewText: clip(viewRes.value.stdout, MAX_BODY_CHARS),
    checksText,
    diffText,
    changedFiles,
  }
}

export const defaultRunReader: RunReader = async (repo, runId) => {
  const { stdout } = await execFileAsync(
    'gh',
    [
      'run', 'view', runId,
      '--repo', repo,
      '--json', 'databaseId,displayTitle,workflowName,status,conclusion,headSha,headBranch,event,createdAt,updatedAt,url,jobs',
    ],
    { timeout: GITHUB_READ_TIMEOUT_MS },
  )
  const parsed = JSON.parse(stdout) as {
    databaseId?: number | string
    displayTitle?: string | null
    workflowName?: string | null
    status?: string | null
    conclusion?: string | null
    headSha?: string | null
    headBranch?: string | null
    event?: string | null
    createdAt?: string | null
    updatedAt?: string | null
    url?: string | null
    jobs?: Array<{
      databaseId?: number | string
      name?: string | null
      status?: string | null
      conclusion?: string | null
      steps?: Array<{ name?: string | null; status?: string | null; conclusion?: string | null }>
    }>
  }
  return {
    runId: String(parsed.databaseId ?? runId),
    workflowName: parsed.workflowName ?? null,
    displayTitle: parsed.displayTitle ?? null,
    status: parsed.status ?? 'unknown',
    conclusion: parsed.conclusion ?? null,
    headSha: parsed.headSha ?? null,
    headBranch: parsed.headBranch ?? null,
    event: parsed.event ?? null,
    url: parsed.url ?? null,
    createdAt: parsed.createdAt ?? null,
    updatedAt: parsed.updatedAt ?? null,
    jobs: Array.isArray(parsed.jobs)
      ? parsed.jobs.map(job => ({
        id: String(job.databaseId ?? ''),
        name: job.name ?? 'unnamed-job',
        status: job.status ?? 'unknown',
        conclusion: job.conclusion ?? null,
        steps: Array.isArray(job.steps)
          ? job.steps.map(step => ({
            name: step.name ?? 'unnamed-step',
            status: step.status ?? 'unknown',
            conclusion: step.conclusion ?? null,
          }))
          : undefined,
      }))
      : [],
  }
}

function collectOrderedPullUrls(
  packet: ReviewPacket,
  recentComments: RawWorkComment[],
  cardDescription?: string | null,
  contractText?: string | null,
  request?: string,
): Array<{ repo: string; number: string; url: string; criterionIds: string[] }> {
  const found: Array<{ repo: string; number: string; url: string; criterionIds: string[] }> = []
  const seen = new Set<string>()
  const addFromText = (text: string, criterionIds: string[]) => {
    for (const match of text.matchAll(PR_URL_RE)) {
      const repo = match[1]!
      const number = match[2]!
      const key = `${repo}#${number}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push({
        repo,
        number,
        url: `https://github.com/${repo}/pull/${number}`,
        criterionIds,
      })
      if (!request && found.length >= MAX_PRS_PER_CARD) return
    }
  }

  // Prefer evidence URLs first, then recent comments, description, contract
  const allCriteria = packet.plan.map(c => c.criterion_id)
  if (request) {
    addFromText(request, allCriteria)
    return found
  }
  for (const item of packet.evidence) {
    if (item.source.url) addFromText(item.source.url, item.criterion_ids.length ? item.criterion_ids : allCriteria)
    if (found.length >= MAX_PRS_PER_CARD) return found
  }
  for (const c of recentComments) {
    if (c.body) addFromText(c.body, allCriteria)
    if (found.length >= MAX_PRS_PER_CARD) return found
  }
  if (cardDescription) addFromText(cardDescription, allCriteria)
  if (found.length < MAX_PRS_PER_CARD && contractText) addFromText(contractText, allCriteria)
  return found
}

interface OrderedRunTarget {
  repo: string
  runId: string
  jobIds: string[]
  url: string
  criterionIds: string[]
}

function collectOrderedRunUrls(
  packet: ReviewPacket,
  recentComments: RawWorkComment[],
  cardDescription?: string | null,
  contractText?: string | null,
  request?: string,
): OrderedRunTarget[] {
  const found: OrderedRunTarget[] = []
  const byKey = new Map<string, OrderedRunTarget>()
  const addFromText = (text: string, criterionIds: string[]) => {
    for (const match of text.matchAll(RUN_URL_RE)) {
      const repo = match[1]!
      const runId = match[2]!
      const jobId = match[3] ?? null
      const key = `${repo}#${runId}`
      const existing = byKey.get(key)
      if (existing) {
        if (jobId && !existing.jobIds.includes(jobId)) existing.jobIds.push(jobId)
        continue
      }
      if (!request && found.length >= MAX_RUNS_PER_CARD) continue
      const entry: OrderedRunTarget = {
        repo,
        runId,
        jobIds: jobId ? [jobId] : [],
        url: `https://github.com/${repo}/actions/runs/${runId}`,
        criterionIds,
      }
      byKey.set(key, entry)
      found.push(entry)
    }
  }

  const allCriteria = packet.plan.map(c => c.criterion_id)
  if (request) {
    addFromText(request, allCriteria)
    return found
  }
  for (const item of packet.evidence) {
    if (item.source.url) addFromText(item.source.url, item.criterion_ids.length ? item.criterion_ids : allCriteria)
    for (const media of item.media) {
      if (media.url) addFromText(media.url, item.criterion_ids.length ? item.criterion_ids : allCriteria)
      if (media.caption) addFromText(media.caption, item.criterion_ids.length ? item.criterion_ids : allCriteria)
    }
  }
  for (const c of recentComments) {
    if (c.body) addFromText(c.body, allCriteria)
  }
  if (cardDescription) addFromText(cardDescription, allCriteria)
  if (contractText) addFromText(contractText, allCriteria)
  return found.slice(0, MAX_RUNS_PER_CARD)
}

function splitStatements(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const merged: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line) continue
    // Keep a heading/label line together with its immediately following bullet/value line if it has no card key yet.
    if (FOLLOW_UP_STATEMENT_RE.test(line) && !/\b[A-Z][A-Z0-9_]*-[1-9]\d*\b/.test(line) && i + 1 < lines.length) {
      const next = lines[i + 1]!.trim()
      if (next) {
        merged.push(`${line} ${next}`)
        i++
        continue
      }
    }
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const trimmed = sentence.trim()
      if (trimmed) merged.push(trimmed)
    }
  }
  return merged
}

function extractKeysInOrder(
  cardKey: string,
  text: string,
  allowedProjects: ReadonlySet<string>,
): string[] {
  const projects = cardProjects([cardKey])
  const keys: string[] = []
  const seen = new Set<string>()
  for (const [key, prefix] of text.matchAll(/\b([A-Z][A-Z0-9_]*)-[1-9]\d*\b/g)) {
    if (key !== cardKey && (projects.has(prefix!) || allowedProjects.has(prefix!)) && !seen.has(key)) {
      seen.add(key)
      keys.push(key)
    }
  }
  return keys
}

function collectLinkedCardKeys(
  packet: ReviewPacket,
  recentComments: RawWorkComment[],
  allowedProjects: ReadonlySet<string>,
  cardLinks?: RawCardLink[],
  cardDescription?: string | null,
  contractText?: string | null,
  request?: string,
): { keys: string[]; allNamedKeys: string[]; citedCommentIds: Set<string> } {
  const ordered: string[] = []
  const seen = new Set<string>(request ? [] : [packet.card_key])
  const citedCommentIds = new Set<string>()

  const pushKeys = (text: string, excludeCardKey = packet.card_key) => {
    for (const key of extractKeysInOrder(excludeCardKey, text, allowedProjects)) {
      if (!seen.has(key)) {
        seen.add(key)
        ordered.push(key)
      }
    }
  }

  const scanComments = (text: string) => {
    for (const match of text.matchAll(request ? COMMENT_ID_RE : /\b([1-9]\d{4,7})\b/g)) {
      citedCommentIds.add(match[1]!)
    }
  }

  if (request) {
    const cleanRequest = request.replace(PR_URL_RE, '').replace(RUN_URL_RE, '')
    pushKeys(cleanRequest, '')
    scanComments(cleanRequest)
    if (!ordered.length && citedCommentIds.size) ordered.push(packet.card_key)
    return { keys: ordered, allNamedKeys: ordered, citedCommentIds }
  }

  // Tier 1a: Text naming where a fault, gap, or remaining part went (newest statement first)
  const datedComments = [...recentComments].sort((a, b) => {
    const ta = Date.parse(a.created_at)
    const tb = Date.parse(b.created_at)
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
    return 0
  })
  for (const comment of datedComments) {
    if (!comment.body) continue
    scanComments(comment.body)
    const statements = splitStatements(comment.body).reverse()
    for (const stmt of statements) {
      if (FOLLOW_UP_STATEMENT_RE.test(stmt)) {
        pushKeys(stmt)
      }
    }
  }

  const undatedTexts: Array<string | null | undefined> = [
    ...packet.findings.map(f => f.note),
    ...packet.evidence.flatMap(item => [item.source.url, ...item.media.flatMap(m => [m.caption, m.url])]),
    cardDescription,
    contractText,
  ]
  for (const text of undatedTexts) {
    if (!text) continue
    scanComments(text)
    const statements = splitStatements(text).reverse()
    for (const stmt of statements) {
      if (FOLLOW_UP_STATEMENT_RE.test(stmt)) {
        pushKeys(stmt)
      }
    }
  }

  // Tier 1b: Jira's own links when present
  for (const link of cardLinks ?? []) {
    if (link.target_key) pushKeys(link.target_key)
  }

  // Tier 2: Cards named in any criterion
  for (const criterion of packet.plan) {
    const criterionText = [
      criterion.outcome.given,
      criterion.outcome.when,
      criterion.outcome.expect,
      criterion.outcome.fails_if,
      criterion.proof_required,
      criterion.setup.data,
      ...criterion.setup.steps,
    ].join(' ')
    pushKeys(criterionText)
    scanComments(criterionText)
  }

  // Tier 3: The rest (evidence, related_cards, remaining comments, description, contract)
  for (const item of packet.evidence) {
    if (item.source.url) pushKeys(item.source.url)
    for (const media of item.media) {
      if (media.caption) pushKeys(media.caption)
      if (media.url) pushKeys(media.url)
    }
  }
  for (const rel of packet.related_cards) {
    pushKeys(rel.key)
  }
  for (const comment of recentComments) {
    if (comment.body) pushKeys(comment.body)
  }
  if (cardDescription) pushKeys(cardDescription)
  if (contractText) pushKeys(contractText)

  return {
    keys: ordered.slice(0, MAX_LINKED_CARDS),
    allNamedKeys: ordered,
    citedCommentIds,
  }
}

function isCandidatePictureAttachment(att: AttachmentMeta): boolean {
  if (/^tinstar-contract-/i.test(att.filename)) return false
  const mime = (att.mime_type ?? '').toLowerCase().split(';')[0]!.trim()
  if (mime.startsWith('image/')) return true
  if (IMAGE_EXTENSIONS.test(att.filename)) return true
  if ((!mime || mime === 'application/octet-stream') && !NON_IMAGE_EXTENSIONS.test(att.filename)) {
    return true
  }
  return false
}

export interface EvidenceOpenerDeps {
  allowedProjects?: ReadonlySet<string>
  recentComments?: RawWorkComment[]
  pullReader?: PullReader
  runReader?: RunReader
  jiraReader?: JiraCardReader
  serverUrl?: string | null
  serverToken?: string | null
  attachmentReader?: AttachmentReader
}

/**
 * Create a bounded read-only evidence opener that reads:
 * 1. Pull requests (description, changed files, named checks, and bounded diff)
 * 2. GitHub Actions runs (result, commit, branch, trigger, and jobs)
 * 3. Attached PNG/JPEG/WebP pictures (checked by content, newest first)
 * 4. Linked Jira cards and exact cited comments (ranked with follow-ups first)
 * Every opened item records exact provenance (`opened_scope`) so metadata-only
 * reads never masquerade as behavioral proof.
 */
export function createReadOnlyEvidenceOpener(deps: EvidenceOpenerDeps = {}): IndependentCheckHandler {
  const pullReader = deps.pullReader ?? defaultPullReader
  const runReader = deps.runReader ?? defaultRunReader
  const jiraReader = deps.jiraReader
  const serverUrl = deps.serverUrl?.trim() || null
  const attachmentReader = deps.attachmentReader
    ?? (serverUrl ? createHttpAttachmentReader(serverUrl, deps.serverToken) : null)

  return async ({
    packet,
    cardId,
    cardLinks,
    cardDescription,
    contractText,
    openEvidenceRequest,
    missingCriterionIds,
    recentComments = deps.recentComments,
    tempDir,
  }) => {
    const comments = recentComments ?? []
    const request = openEvidenceRequest?.text
    const prs = collectOrderedPullUrls(packet, comments, cardDescription, contractText, request)
    const runs = collectOrderedRunUrls(packet, comments, cardDescription, contractText, request)
    const projects = new Set([
      ...cardProjects([packet.card_key]),
      ...(deps.allowedProjects ?? []),
      ...cardProjects((cardLinks ?? []).map(l => l.target_key ?? '').filter(Boolean)),
    ])
    const {
      keys: selectedKeys,
      allNamedKeys,
      citedCommentIds,
    } = collectLinkedCardKeys(packet, comments, projects, cardLinks, cardDescription, contractText, request)
    const keys = [...selectedKeys]

    const requestText = request?.replace(PR_URL_RE, '').replace(RUN_URL_RE, '') ?? ''
    const wantsPull = /\b(?:PRs?|pull requests?|diffs?)\b/i.test(requestText)
    const wantsRun = WANTS_RUN_RE.test(requestText)
    const wantsCard = WANTS_CARD_RE.test(requestText)
    const wantsPicture = WANTS_PICTURE_RE.test(requestText)
    const linkedEvidence = /\blinked evidence\b/i.test(requestText)
    if (!prs.length && (wantsPull || linkedEvidence)) {
      prs.push(...collectOrderedPullUrls(packet, comments, cardDescription, contractText))
    }
    if (!runs.length && (wantsRun || linkedEvidence)) {
      runs.push(...collectOrderedRunUrls(packet, comments, cardDescription, contractText))
    }
    if (!keys.length && (wantsCard || linkedEvidence)) {
      keys.push(...collectLinkedCardKeys(packet, comments, projects, cardLinks, cardDescription, contractText).keys)
    }
    const missingTarget = (wantsPull && !prs.length) || (wantsRun && !runs.length) || (wantsCard && !keys.length)
    const noTarget = openEvidenceRequest && !prs.length && !runs.length && !keys.length && !(wantsPicture && attachmentReader && cardId)
    if (noTarget && missingCriterionIds.length) {
      prs.push(...collectOrderedPullUrls(packet, comments, cardDescription, contractText))
      runs.push(...collectOrderedRunUrls(packet, comments, cardDescription, contractText))
      keys.push(...collectLinkedCardKeys(packet, comments, projects, cardLinks, cardDescription, contractText).keys)
    }

    const newEvidence: EvidenceItem[] = []
    const unavailableSources: UnavailableSourceNotice[] = []
    const openedImages: OpenedImageAttachment[] = []
    const openedCardKeys = new Set<string>()
    const allCriteria = packet.plan.map(c => c.criterion_id)

    // 1. Open up to MAX_PRS_PER_CARD pull requests
    for (const pr of prs.slice(0, MAX_PRS_PER_CARD)) {
      try {
        const readback = await pullReader(pr.repo, pr.number)
        const hasDiffAndChecks = Boolean(readback.diffText && readback.checksText)
        const openedScope = hasDiffAndChecks ? 'pr_full_readback' : 'pr_metadata_only'
        const media: EvidenceItem['media'] = [
          { kind: 'pr_view', url: pr.url, caption: readback.viewText },
        ]
        if (readback.checksText) {
          media.push({ kind: 'pr_checks', url: pr.url, caption: readback.checksText })
        }
        if (readback.changedFiles.length > 0) {
          media.push({
            kind: 'changed_files',
            url: pr.url,
            caption: `Changed files (${readback.changedFiles.length}): ${readback.changedFiles.slice(0, 40).join(', ')}`,
          })
        }
        if (readback.diffText) {
          media.push({ kind: 'pr_diff', url: pr.url, caption: readback.diffText })
        }

        newEvidence.push(evidenceItemSchema.parse({
          evidence_id: `opened-pr-${pr.repo}-${pr.number}`,
          criterion_ids: pr.criterionIds,
          source: {
            kind: 'pr_readback',
            id: `${pr.repo}#${pr.number}`,
            url: pr.url,
          },
          captured_at: new Date().toISOString(),
          environment: 'github-read-only',
          role: 'inspector-gh-axi',
          build_revision: packet.build.revision,
          reported_by: 'inspector:gh-axi',
          access: { status: 'available', reason: null },
          media: media.map(item => ({ ...item, caption: clip(item.caption, MAX_CAPTION_CHARS) })),
          opened_scope: openedScope,
          changed_files: readback.changedFiles,
        }))
      } catch (error) {
        unavailableSources.push({
          source: `github:${pr.repo}#${pr.number}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not open requested PR proof',
          blocked_action: 'read-only PR inspection',
        })
      }
    }

    // 2. Open up to MAX_RUNS_PER_CARD GitHub Actions runs (one read each)
    for (const run of runs.slice(0, MAX_RUNS_PER_CARD)) {
      try {
        const readback = await runReader(run.repo, run.runId, run.jobIds[0] ?? null)
        const summaryText = [
          `Workflow: ${readback.workflowName ?? 'unknown'}`,
          `Title: ${readback.displayTitle ?? 'none'}`,
          `Result: status=${readback.status}, conclusion=${readback.conclusion ?? 'none'}`,
          `Commit: ${readback.headSha ?? 'unknown'}`,
          `Branch: ${readback.headBranch ?? 'unknown'}`,
          `Trigger: ${readback.event ?? 'unknown'}`,
          readback.createdAt ? `Created: ${readback.createdAt}` : null,
        ].filter(Boolean).join(' | ')

        const targetedJobs = run.jobIds.length
          ? readback.jobs.filter(j => run.jobIds.includes(j.id))
          : []
        const jobsLines = readback.jobs.map(job => {
          const base = `- ${job.name} (id=${job.id || 'unknown'}): status=${job.status}, conclusion=${job.conclusion ?? 'none'}`
          const shouldShowSteps = targetedJobs.includes(job) || job.conclusion === 'failure'
          if (!shouldShowSteps || !job.steps?.length) return base
          const stepSummary = job.steps
            .map(step => `${step.name}: ${step.conclusion ?? step.status}`)
            .join('; ')
          return `${base} [steps: ${stepSummary}]`
        })
        const jobsText = jobsLines.length > 0
          ? clip(`Jobs (${readback.jobs.length}):\n${jobsLines.join('\n')}`, MAX_CAPTION_CHARS)
          : 'Jobs: none recorded'

        const media: EvidenceItem['media'] = [
          { kind: 'run_summary', url: readback.url ?? run.url, caption: clip(summaryText, MAX_CAPTION_CHARS) },
          { kind: 'run_jobs', url: readback.url ?? run.url, caption: jobsText },
        ]

        newEvidence.push(evidenceItemSchema.parse({
          evidence_id: `opened-run-${run.repo}-${run.runId}`,
          criterion_ids: run.criterionIds,
          source: {
            kind: 'ci_run_readback',
            id: `${run.repo}#run-${run.runId}`,
            url: readback.url ?? run.url,
          },
          captured_at: new Date().toISOString(),
          environment: 'github-read-only',
          role: 'inspector-gh',
          build_revision: packet.build.revision,
          reported_by: 'inspector:gh',
          access: { status: 'available', reason: null },
          media,
          opened_scope: 'ci_run_readback',
          run_result: readback.conclusion ?? readback.status,
          run_commit: readback.headSha,
          run_branch: readback.headBranch,
          run_trigger: readback.event,
          run_jobs: readback.jobs.map(j => ({ id: j.id, name: j.name, status: j.status, conclusion: j.conclusion })),
        }))
      } catch (error) {
        unavailableSources.push({
          source: `github-run:${run.repo}#${run.runId}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not open requested GitHub Actions run',
          blocked_action: 'read-only GitHub Actions run inspection',
        })
      }
    }

    // 3. Open up to MAX_LINKED_CARDS Jira cards and cited comments
    for (const linkedKey of keys.slice(0, MAX_LINKED_CARDS)) {
      try {
        const local = linkedKey === packet.card_key && recentComments !== undefined
        const record: RawWorkCardRecord | null = local && comments.length && (citedCommentIds.size || !jiraReader)
          ? { card: { id: linkedKey, key: linkedKey, name: packet.card_title }, comments }
          : await jiraReader?.(linkedKey) ?? null
        if (!record || record.outcome === 'unavailable') {
          unavailableSources.push({
            source: `card:${linkedKey}`,
            reason: clip(record?.message ?? '', 1000) || CARD_UNAVAILABLE,
            blocked_action: 'read-only linked card inspection',
          })
          continue
        }
        const cardComments = linkedKey !== packet.card_key
          ? normalizeCommentsChronological(record.comments)
          : recentComments ?? reconstructReviewEpisodes(record, { includeOpenEpisode: true })
            .find(episode => episode.episodeId.endsWith(':open'))?.asOfInput.priorComments ?? []
        const cited = cardComments.filter(c => citedCommentIds.has(c.id))
        const recent = openEvidenceRequest && cited.length ? [] : cardComments.slice(-MAX_COMMENTS_PER_LINKED_CARD)
        const selected = [...new Map([...cited, ...recent].map(c => [c.id, c])).values()]
          .slice(0, MAX_COMMENTS_PER_LINKED_CARD)

        const cardUrl = record.card.url || null
        const media: EvidenceItem['media'] = [
          {
            kind: 'jira_card_summary',
            url: cardUrl,
            caption: clip(
              `${linkedKey} (${record.card.status ?? 'unknown'}): ${record.card.name ?? ''} | owner=${record.card.owner ?? 'none'} | description=${record.card.description ?? ''}`,
              MAX_BODY_CHARS,
            ),
          },
          ...selected.map(c => ({
            kind: citedCommentIds.has(c.id) ? 'jira_cited_comment' : 'jira_comment',
            url: cardUrl,
            caption: `[${c.id}] ${c.created_at}: ${clip(c.body ?? '', MAX_COMMENT_CHARS)}`,
          })),
        ]

        newEvidence.push(evidenceItemSchema.parse({
          evidence_id: `opened-card-${linkedKey}`,
          criterion_ids: allCriteria,
          source: {
            kind: 'jira_card_readback',
            id: linkedKey,
            url: cardUrl,
          },
          captured_at: new Date().toISOString(),
          environment: 'jira-read-only',
          role: 'inspector-get-work',
          build_revision: packet.build.revision,
          reported_by: 'inspector:get_work',
          access: { status: 'available', reason: null },
          media: media.map(item => ({ ...item, caption: clip(item.caption, MAX_CAPTION_CHARS) })),
          opened_scope: 'jira_card_readback',
          opened_comment_ids: selected.map(c => c.id),
        }))
        openedCardKeys.add(linkedKey)
      } catch (error) {
        unavailableSources.push({
          source: `card:${linkedKey}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || CARD_UNAVAILABLE,
          blocked_action: 'read-only linked card inspection',
        })
      }
    }

    // 4. Open up to MAX_PICTURES_PER_CARD PNG/JPEG/WebP attachments (newest first)
    const shouldFetchPictures = Boolean(attachmentReader && cardId)
      && (!openEvidenceRequest || wantsPicture || linkedEvidence)
    if (shouldFetchPictures && attachmentReader && cardId) {
      try {
        const rawList = await attachmentReader.list(cardId)
        const sorted = [...rawList].sort((a, b) => {
          const ta = Date.parse(a.created_at ?? '')
          const tb = Date.parse(b.created_at ?? '')
          if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
          if (Number.isFinite(tb) && !Number.isFinite(ta)) return 1
          if (Number.isFinite(ta) && !Number.isFinite(tb)) return -1
          return Number(b.id) - Number(a.id)
        })
        for (const att of sorted) {
          if (!isCandidatePictureAttachment(att)) continue
          if (openedImages.length >= MAX_PICTURES_PER_CARD) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: `Picture not opened: exceeded ${MAX_PICTURES_PER_CARD}-picture limit per card`,
              blocked_action: 'read-only picture attachment inspection',
            })
            continue
          }
          if (typeof att.size === 'number' && att.size > MAX_PICTURE_BYTES) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: `Picture exceeds 5 MB limit (${att.size} bytes > ${MAX_PICTURE_BYTES} bytes)`,
              blocked_action: 'read-only picture attachment inspection',
            })
            continue
          }
          try {
            const bytes = await attachmentReader.download(cardId, att.id, MAX_PICTURE_BYTES)
            if (bytes.byteLength === 0 || bytes.byteLength > MAX_PICTURE_BYTES) {
              unavailableSources.push({
                source: `attachment:${att.id}:${att.filename}`,
                reason: bytes.byteLength === 0
                  ? 'Picture attachment is empty'
                  : `Picture exceeds 5 MB limit (${bytes.byteLength} bytes > ${MAX_PICTURE_BYTES} bytes)`,
                blocked_action: 'read-only picture attachment inspection',
              })
              continue
            }
            const format = detectImageFormat(bytes)
            if (!format) {
              unavailableSources.push({
                source: `attachment:${att.id}:${att.filename}`,
                reason: 'Attachment content is not a valid PNG, JPEG, or WebP picture',
                blocked_action: 'read-only picture attachment inspection',
              })
              continue
            }
            const pictureNumber = openedImages.length + 1
            const fileName = `pic-${String(pictureNumber).padStart(2, '0')}.${format.ext}`
            const savedPath = tempDir ? join(tempDir, fileName) : ''
            if (tempDir) {
              writeFileSync(savedPath, bytes, { mode: 0o600 })
            }
            const evidenceId = `opened-image-${att.id}`
            const baseAttachmentUrl = serverUrl
              ? `${serverUrl.replace(/\/+$/, '')}/api/reconciliation/attachments?card_id=${encodeURIComponent(cardId)}&attachment_id=${encodeURIComponent(att.id)}`
              : null
            openedImages.push({
              attachmentId: att.id,
              number: pictureNumber,
              filename: att.filename,
              createdAt: att.created_at ?? null,
              mimeType: format.mimeType,
              bytes: bytes.byteLength,
              path: savedPath,
              evidenceId,
            })
            newEvidence.push(evidenceItemSchema.parse({
              evidence_id: evidenceId,
              criterion_ids: allCriteria,
              source: {
                kind: 'image_attachment_readback',
                id: `attachment:${att.id}`,
                url: baseAttachmentUrl,
              },
              captured_at: normalizeIsoTimestamp(att.created_at),
              environment: 'jira-attachment-read-only',
              role: 'inspector-attachment-reader',
              build_revision: packet.build.revision,
              reported_by: 'inspector:attachment',
              access: { status: 'available', reason: null },
              media: [
                {
                  kind: 'image_attachment',
                  url: baseAttachmentUrl,
                  caption: clip(
                    `Picture #${pictureNumber}: ${att.filename} (date: ${att.created_at ?? 'unknown'}, type: ${format.mimeType}, size: ${bytes.byteLength} bytes)`,
                    MAX_CAPTION_CHARS,
                  ),
                },
              ],
              opened_scope: 'image_attachment_readback',
              attachment_id: att.id,
              attachment_filename: att.filename,
              attachment_created_at: att.created_at ?? null,
              picture_number: pictureNumber,
            }))
          } catch (error) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not read picture attachment',
              blocked_action: 'read-only picture attachment inspection',
            })
          }
        }
      } catch (error) {
        unavailableSources.push({
          source: `attachments:${packet.card_key}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not list card picture attachments',
          blocked_action: 'read-only picture attachment inspection',
        })
      }
    }

    const unopenedLinkedCards = allNamedKeys.filter(key => key !== packet.card_key && !openedCardKeys.has(key))

    if (openEvidenceRequest) {
      const pictureRequirementMet = !wantsPicture
        || (openedImages.length > 0 && !unavailableSources.some(s => s.source.startsWith('attachment')))
      const answered = !noTarget && !missingTarget && pictureRequirementMet
        && newEvidence.length > 0 && newEvidence.length >= prs.length + runs.length + keys.length
        && newEvidence.every(item => item.opened_scope !== 'pr_metadata_only')
        && [...citedCommentIds].every(id => newEvidence.some(item =>
          Array.isArray(item.opened_comment_ids) && item.opened_comment_ids.includes(id)))
      return {
        newEvidence,
        unavailableSources,
        openedImages,
        unopenedLinkedCards,
        resolvedEvidenceRequest: {
          request_id: openEvidenceRequest.request_id,
          state: answered ? 'answered' : 'blocked',
          evidence_ids: noTarget ? [] : newEvidence.map(item => item.evidence_id),
          blocker: answered ? null : noTarget
            ? 'No openable PR, run, card, picture or comment identified for this request'
            : unavailableSources[0]?.reason ?? 'Could not open all requested proof',
        },
      }
    }
    if (newEvidence.length === 0 && unavailableSources.length === 0 && unopenedLinkedCards.length === 0) return null
    return { newEvidence, unavailableSources, openedImages, unopenedLinkedCards }
  }
}
