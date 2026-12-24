import { execFile } from 'node:child_process'
import { createWriteStream, mkdirSync, openSync, readSync, closeSync, writeFileSync } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { dirname, extname, join } from 'node:path'
import { promisify } from 'node:util'
import { criterionMatcher, evidenceItemSchema, type EvidenceItem, type ReviewPacket } from '../../../shared/reviewPacket'
import { ClipJobBusyError, ClipResourceLimitError } from '../producer/ffmpegRunner'
import { redactSourceText } from '../../../shared/searchDocuments'
import { cardProjects, normalizeCommentsChronological, reconstructReviewEpisodes } from './history'
import { jiraAttachmentMaxBytes } from '../../reconciliation/jiraWorkRules'
import {
  buildRecordingJudgeNotes,
  extractRecordingStills,
  measureRecordingPauses,
  recordingOpenFailureReason,
  recordingPictureLabel,
  formatRecordingTime,
  recordingPauseEvidenceId,
  recordingSpeechEvidenceId,
  recordingStillEvidenceId,
  transcribeRecordingSpeech,
  type RecordingReadOptions,
  type SpeechLine,
} from './recordingStills'
import type { IndependentCheckHandler } from './runner'
import type {
  OpenedImageAttachment,
  OpenedTextAttachment,
  RawCardLink,
  RawWorkCardRecord,
  RawWorkComment,
  UnavailableSourceNotice,
} from './types'

const execFileAsync = promisify(execFile)

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#][^\s)]*)?/g
const RUN_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)(?:\/job\/([1-9]\d*))?(?:[/?#][^\s)]*)?/g
const COMMIT_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/commit\/([0-9a-f]{7,40})(?:[/?#][^\s)]*)?/gi
const PREFIXED_COMMIT_RE = /\b(?:commit|sha|head|merge(?:d)?(?:\s+commit)?|rev(?:ision)?)\b[\s:#=-]*([0-9a-f]{7,40})\b/gi
const STANDALONE_COMMIT_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])([0-9a-f]{7,40})\b/gi
const COMMENT_ID_RE = /\b(?:focusedCommentId|comment(?:Id)?)[\s:#=-]+([1-9]\d*)\b/gi

const FOLLOW_UP_STATEMENT_RE =
  /\b(?:follow[- ]?up|follow[- ]?on|moved?\s+to|tracked\s+(?:separately\s+)?(?:in|under|on|at|as)|split\s+(?:to|into|off(?:\s+to|\s+into)?)|separate\s+(?:card|ticket|issue)|superseded\s+by|replaced\s+by|deferred\s+to|handed\s+off\s+to|remains?\s+(?:with|in|on|under)|fixed\s+(?:in|under|on)|opened\s+(?:as|in|under)|filed\s+(?:as|in|under))\b/i
const WANTS_CARD_RE =
  /\b(?:(?:linked|related|parent|child|follow[- ]?up|follow[- ]?on|separate|other|another|referenced|blocking|blocked|prerequisite|named|mentioned)\s+(?:jira\s+)?(?:cards?|tickets?|issues?)|jira\s+(?:cards?|tickets?)|(?:open|read|inspect|fetch)\s+(?:the\s+)?tickets?)\b/i
const WANTS_RUN_RE = /\b(?:actions?\s+runs?|workflow\s+runs?|github\s+(?:actions?\s+)?runs?|ci\s+runs?)\b/i
const WANTS_PICTURE_RE = /\b(?:pictures?|images?|screenshots?|photos?)\b/i
const WANTS_RECORDING_RE = /\b(?:recordings?|videos?|clips?)\b/i
const WANTS_TEXT_FILE_RE = /\b(?:attachments?|files?|logs?|txt|csv|json|markdown|readings?|outputs?)\b/i
const RECORDING_NAME_STOP = new Set([
  'open', 'the', 'a', 'an', 'this', 'that', 'recording', 'recordings', 'video', 'videos',
  'clip', 'clips', 'attachment', 'attachments', 'file', 'files', 'named', 'called', 'please',
])

export function requestedRecordingFilenames(text: string): string[] {
  const names: string[] = []
  const re = /\.(?:mp4|webm|mov)\b/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(text))) {
    const tokens = text.slice(0, match.index).split(/[\s"'`()]+/).filter(Boolean)
    const kept: string[] = []
    for (let i = tokens.length - 1; i >= 0; i--) {
      const token = tokens[i]!
      if (RECORDING_NAME_STOP.has(token.toLowerCase())) break
      kept.unshift(token)
    }
    const stem = kept.join(' ').trim()
    if (!stem) continue
    names.push(`${stem}${text.slice(match.index, match.index + match[0].length)}`)
  }
  return [...new Set(names)]
}

const MAX_PRS_PER_CARD = 3
const MAX_RUNS_PER_CARD = 8
const MAX_WORKFLOW_DISCOVERY_READS = 4
const MAX_JOB_LOGS_PER_CARD = 4
const MAX_JOB_LOG_CHARS = 8_000
const JOB_LOG_TIMEOUT_MS = 30_000
const JOB_LOG_MAX_BYTES = 20 * 1024 * 1024
const MAX_COMMITS_PER_CARD = 6
const MAX_LINKED_CARDS = 6
const MAX_PICTURES_PER_CARD = 24
export const MAX_PICTURE_BYTES = 5 * 1024 * 1024
export const MAX_TOTAL_PICTURE_BYTES = 40 * 1024 * 1024
export const MAX_RECORDING_BYTES = jiraAttachmentMaxBytes
export const MAX_TOTAL_RECORDING_BYTES = 60 * 1024 * 1024
export const MAX_RECORDINGS_PER_CARD = 5
const MAX_RECORDING_STILLS_PER_FILE = 12
const MAX_TEXT_FILES_PER_CARD = 6
export const MAX_TEXT_ATTACHMENT_BYTES = 200 * 1024
export const MAX_TEXT_ATTACHMENT_CHARS = 12_000
export const MAX_TOTAL_TEXT_ATTACHMENT_CHARS = 40_000
const GITHUB_READ_TIMEOUT_MS = 20_000
const ATTACHMENT_READ_TIMEOUT_MS = 20_000
const MAX_COMMENTS_PER_LINKED_CARD = 6
const MAX_BODY_CHARS = 3_000
export const MAX_PR_VIEW_CHARS = 12_000
export const MAX_TOTAL_DIFF_CHARS = 80_000
const MAX_CHECKS_CHARS = 4_000
const MAX_CAPTION_CHARS = 4_000
const MAX_MEDIA_CHUNK_CHARS = 3_900
const MAX_COMMENT_CHARS = 1_500
const CARD_UNAVAILABLE = 'Linked card unavailable via read-only get_work'
const NON_IMAGE_EXTENSIONS = /\.(?:txt|log|json|csv|md|pdf|zip|tar|gz|html|htm|xml|svg|yml|yaml|mp4|webm|mov)$/i
const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|webp)$/i
const VIDEO_EXTENSIONS = /\.(?:mp4|webm|mov)$/i
const TEXT_FILE_EXTENSIONS = /\.(?:txt|log|md|csv|json)$/i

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

function gitPath(value: string): string {
  if (!value.startsWith('"')) return value
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' }
  return value.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (token, escaped) =>
    escaped ? escapes[escaped] ?? escaped
      : Buffer.from(token.split('\\').slice(1).map(byte => parseInt(byte, 8))).toString())
}

function chunkCaptionMedia(kind: string, url: string | null, text: string): EvidenceItem['media'] {
  const clean = text.trim()
  if (!clean) return []
  if (clean.length <= MAX_CAPTION_CHARS) {
    return [{ kind, url, caption: clean }]
  }
  const media: EvidenceItem['media'] = []
  for (let offset = 0; offset < clean.length; offset += MAX_MEDIA_CHUNK_CHARS) {
    media.push({ kind, url, caption: clean.slice(offset, offset + MAX_MEDIA_CHUNK_CHARS) })
  }
  return media
}

interface DiffFileSection {
  path: string
  text: string
}

function splitDiffByFile(diffText: string): DiffFileSection[] {
  const sections: DiffFileSection[] = []
  for (const text of diffText.split(/\n(?=diff --git )/)) {
    if (!text.startsWith('diff --git ')) continue
    const [header, ...metadata] = text.split(/^@@/m, 1)[0]!.split('\n')
    const rename = metadata.find(line => line.startsWith('rename to '))
    const destination = metadata.find(line => line.startsWith('+++ b/') || line.startsWith('+++ "b/'))
    let path: string | undefined
    if (rename) path = gitPath(rename.slice('rename to '.length))
    else if (destination) path = gitPath(destination.slice(4).replace(/\t$/, '')).slice(2)
    else {
      const same = /^diff --git a\/(.+) b\/\1$/.exec(header!)
      const match = /^diff --git (?:"a\/(?:[^"\\]|\\.)+"|a\/.+?) ("b\/(?:[^"\\]|\\.)+"|b\/.+)$/.exec(header!)
      path = same?.[1] ?? (match ? gitPath(match[1]!).slice(2) : undefined)
    }
    if (path) sections.push({ path, text })
  }
  return sections
}

function classifyDiffFile(path: string, namedTextCorpus: string): number {
  const normalized = path.replace(/^\.\//, '')
  const baseName = normalized.split('/').pop() ?? normalized
  if (
    namedTextCorpus.includes(normalized)
    || (baseName.length >= 4 && namedTextCorpus.includes(baseName))
  ) {
    return 0
  }
  if (/(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|(?:dist|build|generated)\/)|(?:\.min\.(?:js|css)|\.generated\.[^.]+|\.map)$/i.test(normalized)) {
    return 5
  }
  if (/(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|(?:\.(?:test|spec)\.[^./]+|_test\.[^./]+)$/i.test(normalized)) {
    return 2
  }
  if (/(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|\.[^/]+rc(?:\.[^/]+)?|Dockerfile[^/]*|\.github\/workflows\/.+)|(?:\.(?:config\.[^./]+|yml|yaml|toml|ini|env[^/]*))$/i.test(normalized)) {
    return 3
  }
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|vue|svelte)$/i.test(normalized)) {
    return 1
  }
  return 4
}

function selectPrioritizedDiff(
  diffText: string,
  prBudget: number,
  namedTextCorpus: string,
): {
  diff: string
  includedWholeFiles: string[]
  cutFiles: string[]
  omittedFiles: string[]
} {
  if (prBudget <= 0) {
    const sections = splitDiffByFile(diffText)
    return {
      diff: '',
      includedWholeFiles: [],
      cutFiles: [],
      omittedFiles: sections.map(s => s.path),
    }
  }
  const sections = splitDiffByFile(diffText)
  if (sections.length === 0) {
    const cut = diffText.length > prBudget
    return {
      diff: cut ? diffText.slice(0, prBudget) : diffText,
      includedWholeFiles: [],
      cutFiles: cut ? ['<diff>'] : [],
      omittedFiles: [],
    }
  }

  const ordered = sections
    .map((sec, index) => ({ ...sec, index, priority: classifyDiffFile(sec.path, namedTextCorpus) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)

  let remaining = prBudget
  const chosen: Array<{ path: string; text: string }> = []
  const includedWholeFiles: string[] = []
  const cutFiles: string[] = []
  const omitted: Array<{ path: string; text: string }> = []

  // Pass 1: include whole files first in priority order.
  for (const sec of ordered) {
    const sepLen = chosen.length > 0 ? 1 : 0
    if (sec.text.length + sepLen <= remaining) {
      chosen.push({ path: sec.path, text: sec.text })
      includedWholeFiles.push(sec.path)
      remaining -= sec.text.length + sepLen
    } else {
      omitted.push({ path: sec.path, text: sec.text })
    }
  }

  // Pass 2: if budget remains and high-priority files did not fit whole, include a bounded cut of the next file.
  const finalOmitted: string[] = []
  let didCut = false
  for (const rem of omitted) {
    const sepLen = chosen.length > 0 ? 1 : 0
    if (!didCut && remaining - sepLen >= 400) {
      const sliceLen = remaining - sepLen
      chosen.push({ path: rem.path, text: `${rem.text.slice(0, Math.max(0, sliceLen - 16))}\n… [diff cut]` })
      cutFiles.push(rem.path)
      remaining = 0
      didCut = true
    } else {
      finalOmitted.push(rem.path)
    }
  }

  return {
    diff: chosen.map(c => c.text).join('\n'),
    includedWholeFiles,
    cutFiles,
    omittedFiles: finalOmitted,
  }
}

export interface PullReadbackResult {
  viewText: string
  checksText: string | null
  diffText: string | null
  changedFiles: string[]
  mergeCommit?: string | null
  mergedAt?: string | null
  lastCommit?: string | null
  mergedBy?: string | null
  diffUnreadReason?: string | null
  viewUnreadReason?: string | null
  changedFilesPartial?: boolean
  changedFileCount?: number | null
}

export interface RunJobInfo {
  id: string
  name: string
  status: string
  conclusion: string | null
  runnerName?: string | null
  labels?: string[]
  steps?: Array<{ name: string; status: string; conclusion: string | null }>
}

export interface RunReadbackResult {
  runId: string
  workflowName: string | null
  displayTitle: string | null
  attempt?: number | null
  status: string
  conclusion: string | null
  headSha: string | null
  headBranch: string | null
  event: string | null
  url: string | null
  startedAt?: string | null
  createdAt: string | null
  updatedAt: string | null
  jobs: RunJobInfo[]
  attempt1Jobs?: RunJobInfo[]
}

export type JobLogReader = (repo: string, runId: string, jobId: string) => Promise<string>

export interface CommitRunSummary {
  runId: string
  workflowName: string | null
  displayTitle: string | null
  event: string | null
  headBranch: string | null
  headSha: string | null
  attempt: number | null
  status: string
  conclusion: string | null
  startedAt: string | null
  createdAt: string | null
  url: string | null
}

export interface CommitRunsReadback {
  commitSha: string
  runs: CommitRunSummary[]
}

export interface AttachmentMeta {
  criterion_ids?: string[]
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
  downloadToFile?(cardId: string, attachmentId: string, maxBytes: number, destPath: string): Promise<number>
}

export type PullReader = (repo: string, prNumber: string) => Promise<PullReadbackResult>
export type RunReader = (repo: string, runId: string, jobId?: string | null) => Promise<RunReadbackResult>
export type CommitRunsReader = (repo: string, commitRef: string) => Promise<CommitRunsReadback>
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
    async downloadToFile(cardId: string, attachmentId: string, maxBytes: number, destPath: string): Promise<number> {
      const url = `${baseUrl}/api/reconciliation/attachments?card_id=${encodeURIComponent(cardId)}&attachment_id=${encodeURIComponent(attachmentId)}&max_bytes=${maxBytes}`
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(ATTACHMENT_READ_TIMEOUT_MS) })
      if (!res.ok) {
        throw new Error(`Attachment download failed with HTTP ${res.status}`)
      }
      if (!res.body) {
        throw new Error('Attachment download returned an empty body')
      }
      mkdirSync(dirname(destPath), { recursive: true })
      const out = createWriteStream(destPath, { mode: 0o600 })
      let written = 0
      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          const bytes = chunk as Buffer
          written += bytes.byteLength
          if (written > maxBytes) {
            callback(new Error(`Attachment exceeds ${maxBytes} byte limit (${written} bytes)`))
            return
          }
          callback(null, bytes)
        },
      })
      try {
        await pipeline(Readable.fromWeb(res.body as never), limiter, out)
      } catch (error) {
        try {
          await res.body.cancel()
        } catch {
          // The body may already be closed after a pipeline failure.
        }
        out.destroy()
        throw error
      }
      return written
    },
  }
}

export const defaultPullReader: PullReader = async (repo, prNumber) => {
  const [viewRes, checksRes, diffRes, metaRes] = await Promise.allSettled([
    execFileAsync('gh-axi', ['pr', 'view', prNumber, '--repo', repo, '--full'], { timeout: GITHUB_READ_TIMEOUT_MS }),
    execFileAsync('gh-axi', ['pr', 'checks', prNumber, '--repo', repo], { timeout: GITHUB_READ_TIMEOUT_MS }),
    execFileAsync('gh', ['pr', 'diff', prNumber, '--repo', repo, '--color', 'never'], { timeout: GITHUB_READ_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }),
    execFileAsync('gh', ['pr', 'view', prNumber, '--repo', repo, '--json', 'mergeCommit,mergedAt,headRefOid,mergedBy,files,changedFiles'], { timeout: GITHUB_READ_TIMEOUT_MS }),
  ])

  let mergeCommit: string | null = null
  let mergedAt: string | null = null
  let lastCommit: string | null = null
  let mergedBy: string | null = null
  let listedFiles: string[] = []
  let listedFileCount: number | null = null
  if (metaRes.status === 'fulfilled') {
    try {
      const meta = JSON.parse(metaRes.value.stdout) as {
        mergeCommit?: { oid?: string | null } | null
        mergedAt?: string | null
        headRefOid?: string | null
        mergedBy?: { login?: string | null } | null
        files?: Array<{ path?: string | null }> | null
        changedFiles?: number | null
      }
      mergeCommit = meta.mergeCommit?.oid ?? null
      mergedAt = meta.mergedAt ?? null
      lastCommit = meta.headRefOid ?? null
      mergedBy = meta.mergedBy?.login ?? null
      listedFiles = (meta.files ?? []).map(file => file.path ?? '').filter(Boolean)
      listedFileCount = typeof meta.changedFiles === 'number' ? meta.changedFiles : null
    } catch {
      // Optional merge metadata fallback stays null if unparseable
    }
  }

  const raw = diffRes.status === 'fulfilled' ? diffRes.value.stdout : ''
  const paths = new Set(splitDiffByFile(raw).map(section => section.path))
  const diffText = paths.size ? raw : null
  const files = new Set(listedFiles)
  let paginationFailed = false
  if (listedFileCount === null || files.size < listedFileCount) {
    try {
      const { stdout } = await execFileAsync('gh', [
        'api', '--paginate', `repos/${repo}/pulls/${prNumber}/files?per_page=100`, '--jq', '.[] | .filename | @json',
      ], { timeout: GITHUB_READ_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 })
      for (const line of stdout.split('\n')) {
        if (!line) continue
        const path = JSON.parse(line)
        if (typeof path === 'string' && path) files.add(path)
      }
    } catch {
      paginationFailed = true
    }
  }
  if (paginationFailed || (listedFileCount !== null && files.size < listedFileCount) || !files.size) {
    for (const path of paths) files.add(path)
  }
  const changedFiles = [...files]
  const changedFilesPartial = listedFileCount === null ? paginationFailed : listedFileCount > files.size
  const diffUnreadReason = !raw.trim() ? 'The pull request change could not be read'
    : !diffText ? 'The pull request change could not be split by file'
    : changedFilesPartial || changedFiles.some(path => !paths.has(path)) ? 'Part of the pull request change could not be read'
    : null
  const checksText = checksRes.status === 'fulfilled' ? clip(checksRes.value.stdout, MAX_CHECKS_CHARS) : null
  const viewUnreadReason = viewRes.status === 'fulfilled'
    ? null
    : (viewRes.reason instanceof Error ? viewRes.reason.message : String(viewRes.reason))
  if (viewUnreadReason && !diffText && changedFiles.length === 0) {
    throw viewRes.status === 'rejected' && viewRes.reason instanceof Error
      ? viewRes.reason
      : new Error(viewUnreadReason)
  }

  return {
    viewText: viewRes.status === 'fulfilled' ? clip(viewRes.value.stdout, MAX_PR_VIEW_CHARS) : '',
    checksText,
    diffText,
    changedFiles,
    mergeCommit,
    mergedAt,
    lastCommit,
    mergedBy,
    diffUnreadReason,
    viewUnreadReason,
    changedFilesPartial,
    changedFileCount: listedFileCount,
  }
}

export type ExecCommandFn = (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>

export function createDefaultRunReader(execCmd: ExecCommandFn = execFileAsync): RunReader {
  return async (repo, runId) => {
    const [viewRes, jobsRes] = await Promise.allSettled([
      execCmd(
        'gh',
        [
          'run', 'view', runId,
          '--repo', repo,
          '--json', 'attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,jobs,name,number,startedAt,status,updatedAt,url,workflowName',
        ],
        { timeout: GITHUB_READ_TIMEOUT_MS },
      ),
      execCmd(
        'gh',
        ['api', `/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`],
        { timeout: GITHUB_READ_TIMEOUT_MS },
      ),
    ])

    if (viewRes.status !== 'fulfilled') {
      throw viewRes.reason instanceof Error ? viewRes.reason : new Error(String(viewRes.reason))
    }

    const parsed = JSON.parse(viewRes.value.stdout) as {
      databaseId?: number | string
      displayTitle?: string | null
      workflowName?: string | null
      attempt?: number | null
      status?: string | null
      conclusion?: string | null
      headSha?: string | null
      headBranch?: string | null
      event?: string | null
      startedAt?: string | null
      createdAt?: string | null
      updatedAt?: string | null
      url?: string | null
      jobs?: Array<{
        databaseId?: number | string
        name?: string | null
        status?: string | null
        conclusion?: string | null
        runnerName?: string | null
        runner_name?: string | null
        labels?: string[]
        steps?: Array<{ name?: string | null; status?: string | null; conclusion?: string | null }>
      }>
    }

    let attempt = typeof parsed.attempt === 'number' ? parsed.attempt : null
    let jobs: RunJobInfo[] | null = null

    if (jobsRes.status === 'fulfilled') {
      try {
        const apiParsed = JSON.parse(jobsRes.value.stdout) as {
          jobs?: Array<{
            id?: number | string
            name?: string | null
            status?: string | null
            conclusion?: string | null
            runner_name?: string | null
            labels?: string[]
            run_attempt?: number | null
            steps?: Array<{ name?: string | null; status?: string | null; conclusion?: string | null }>
          }>
        }
        if (Array.isArray(apiParsed.jobs)) {
          if (attempt === null && typeof apiParsed.jobs[0]?.run_attempt === 'number') {
            attempt = apiParsed.jobs[0].run_attempt
          }
          jobs = apiParsed.jobs.map(job => ({
            id: String(job.id ?? ''),
            name: job.name ?? 'unnamed-job',
            status: job.status ?? 'unknown',
            conclusion: job.conclusion ?? null,
            runnerName: job.runner_name ?? null,
            labels: Array.isArray(job.labels) ? job.labels : undefined,
            steps: Array.isArray(job.steps)
              ? job.steps.map(step => ({
                name: step.name ?? 'unnamed-step',
                status: step.status ?? 'unknown',
                conclusion: step.conclusion ?? null,
              }))
              : undefined,
          }))
        }
      } catch {
        // Fall back to jobs from `gh run view` when the jobs API payload is unreadable.
      }
    }

    if (!jobs) {
      jobs = Array.isArray(parsed.jobs)
        ? parsed.jobs.map(job => ({
          id: String(job.databaseId ?? ''),
          name: job.name ?? 'unnamed-job',
          status: job.status ?? 'unknown',
          conclusion: job.conclusion ?? null,
          runnerName: job.runnerName ?? job.runner_name ?? null,
          labels: Array.isArray(job.labels) ? job.labels : undefined,
          steps: Array.isArray(job.steps)
            ? job.steps.map(step => ({
              name: step.name ?? 'unnamed-step',
              status: step.status ?? 'unknown',
              conclusion: step.conclusion ?? null,
            }))
            : undefined,
        }))
        : []
    }

    let attempt1Jobs: RunJobInfo[] | undefined
    if ((attempt ?? 1) > 1) {
      try {
        const { stdout: a1Stdout } = await execCmd(
          'gh',
          ['api', `/repos/${repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100`],
          { timeout: GITHUB_READ_TIMEOUT_MS },
        )
        const a1Parsed = JSON.parse(a1Stdout) as {
          jobs?: Array<{
            id?: number | string
            name?: string | null
            status?: string | null
            conclusion?: string | null
            runner_name?: string | null
            labels?: string[]
          }>
        }
        if (Array.isArray(a1Parsed.jobs)) {
          attempt1Jobs = a1Parsed.jobs.map(job => ({
            id: String(job.id ?? ''),
            name: job.name ?? 'unnamed-job',
            status: job.status ?? 'unknown',
            conclusion: job.conclusion ?? null,
            runnerName: job.runner_name ?? null,
            labels: Array.isArray(job.labels) ? job.labels : undefined,
          }))
        }
      } catch {
        // Optional attempt 1 jobs lookup falls back gracefully if unavailable
      }
    }

    return {
      runId: String(parsed.databaseId ?? runId),
      workflowName: parsed.workflowName ?? null,
      displayTitle: parsed.displayTitle ?? null,
      attempt,
      status: parsed.status ?? 'unknown',
      conclusion: parsed.conclusion ?? null,
      headSha: parsed.headSha ?? null,
      headBranch: parsed.headBranch ?? null,
      event: parsed.event ?? null,
      url: parsed.url ?? null,
      startedAt: parsed.startedAt ?? parsed.createdAt ?? null,
      createdAt: parsed.createdAt ?? null,
      updatedAt: parsed.updatedAt ?? null,
      jobs,
      ...(attempt1Jobs ? { attempt1Jobs } : {}),
    }
  }
}

export const defaultRunReader: RunReader = createDefaultRunReader()

export const defaultJobLogReader: JobLogReader = async (repo, _runId, jobId) => {
  const { stdout } = await execFileAsync(
    'gh',
    ['run', 'view', '--repo', repo, '--job', jobId, '--log'],
    { timeout: JOB_LOG_TIMEOUT_MS, maxBuffer: JOB_LOG_MAX_BYTES },
  )
  return stdout
}

export function maskLogSecrets(text: string): string {
  return redactSourceText(text.replace(/-----BEGIN ([A-Z0-9 -]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[private key omitted]'))
    .replace(/\b(?:github_pat|npm|xox[baprs])_[A-Za-z0-9_-]{12,}\b/g, '[credential omitted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[credential omitted]')
}

const ANSI_ESCAPE_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g
const TEST_RESULT_LINE_RE =
  /[✔✓✗✖]|^\s*(?:ok|not ok)\b|\b(?:\d+\s+(?:passed|passing|failed|failing|skipped|pending|todo|tests?|assertions?)|(?:Tests?|Test Files?|Specs?|Assertions?)\s+\d+\s+(?:passed|failed)|(?:checks?|tests?|specs?|suites?|jobs?)\s+(?:passed|failed)|All\b.{0,80}\b(?:passed|passing)|build\s+(?:succeeded|failed)|(?:PASS|FAIL)\s+\S+|ELIFECYCLE\b)|^\s*(?:PASS|FAIL)\b/i
const TEST_TOTAL_LINE_RE =
  /\b(?:(?:Test Files?|Tests?|Specs?|Assertions?|Snapshots?)\s+\d+\s+(?:passed|failed|skipped)|(?:\d+\s+(?:passed|passing|failed|failing|skipped)(?:\s*\(\d+\))?)|All\b.{0,80}\b(?:passed|passing)|build\s+(?:succeeded|failed)|Totals?:)\b/i
const FAILED_ASSERTION_LINE_RE =
  /\b(?:AssertionError|Assertion failed|Expected:|Received:|FAIL\b|not ok\b|Exception:|Traceback|build failed)\b|[✗✖]|\b(?:checks?|tests?|specs?|suites?|jobs?)\s+failed\b/i

export function selectJobLogExcerpt(
  rawLog: string,
  meta: {
    jobId: string
    jobName: string
    runId: string
    attempt: number
    commit: string | null
    cardTokens: Set<string>
  },
): string {
  const normalized = rawLog
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => {
      return line
        .replace(/^[^\t\n]+\t[^\t\n]+\t(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*)?/, '')
        .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*/, '')
        .replace(/^##\[(?:group|endgroup|command|section)\]/, '')
        .trimEnd()
    })
    .join('\n')
  const cleanedLines = maskLogSecrets(normalized).split('\n')
    .filter(line => line.trim().length > 0)

  const totalLines = cleanedLines.length
  const lowerLines = cleanedLines.map(line => line.toLowerCase())

  // Exclude overly frequent tokens (> 5% of log lines) so noisy build output does not crowd out proof.
  const tokenLineCounts = new Map<string, number>()
  for (const tok of meta.cardTokens) {
    let count = 0
    for (const lower of lowerLines) {
      if (lower.includes(tok)) count++
    }
    if (count > 0) tokenLineCounts.set(tok, count)
  }
  const activeTokens = [...meta.cardTokens].filter(tok => {
    const count = tokenLineCounts.get(tok) ?? 0
    return count > 0 && !(count > 2 && totalLines > 0 && count / totalLines > 0.05)
  })

  const matchCounts = lowerLines.map(lower => {
    let distinct = 0
    for (const tok of activeTokens) {
      if (lower.includes(tok)) distinct++
    }
    return distinct
  })

  const isResultLine = cleanedLines.map(line => TEST_RESULT_LINE_RE.test(line))
  const isTotalLine = cleanedLines.map(line => TEST_TOTAL_LINE_RE.test(line))
  const resultIndices: number[] = []
  const failedNeighborSet = new Set<number>()

  for (let i = 0; i < totalLines; i++) {
    if (isResultLine[i]) resultIndices.push(i)
    if (FAILED_ASSERTION_LINE_RE.test(cleanedLines[i]!)) {
      for (let ctx = Math.max(0, i - 2); ctx <= Math.min(totalLines - 1, i + 2); ctx++) {
        failedNeighborSet.add(ctx)
      }
    }
  }

  // Order of selection:
  // 1. Failed tests and assertions with their +/- 2 neighbours
  // 2. Result lines sharing >= 1 active card word (more distinct words first)
  // 3. Other result lines (totals kept first, then remaining results in line order)
  // 4. Other lines sharing >= 1 active card word (more distinct words first)
  const tier1 = [...failedNeighborSet].sort((a, b) => a - b)
  const pickedFrom = new Set<number>(tier1)

  const tier2 = resultIndices
    .filter(i => !pickedFrom.has(i) && matchCounts[i]! > 0)
    .sort((a, b) => matchCounts[b]! - matchCounts[a]! || a - b)
  for (const i of tier2) pickedFrom.add(i)

  const tier3Totals = resultIndices.filter(i => !pickedFrom.has(i) && isTotalLine[i])
  for (const i of tier3Totals) pickedFrom.add(i)

  const tier3Rest = resultIndices.filter(i => !pickedFrom.has(i))
  for (const i of tier3Rest) pickedFrom.add(i)

  const tier4: number[] = []
  for (let i = 0; i < totalLines; i++) {
    if (!pickedFrom.has(i) && matchCounts[i]! > 0) tier4.push(i)
  }
  tier4.sort((a, b) => matchCounts[b]! - matchCounts[a]! || a - b)

  const prioritizedIndices = [...tier1, ...tier2, ...tier3Totals, ...tier3Rest, ...tier4]

  const headerPrefix = (n: number) =>
    `selected lines, ${n} of ${totalLines} | job=${meta.jobName} (${meta.jobId}) | run=${meta.runId} | attempt=${meta.attempt} | commit=${meta.commit ?? 'unknown'}`
  const headerOverhead = headerPrefix(totalLines).length + 1
  const omittedNoticeReserve = resultIndices.length > 0 ? `\n${resultIndices.length} more result lines not shown`.length : 0
  const bodyBudget = Math.max(0, MAX_JOB_LOG_CHARS - headerOverhead - omittedNoticeReserve)

  const chosenIndices: number[] = []
  let usedChars = 0
  for (const idx of prioritizedIndices) {
    const line = cleanedLines[idx]!
    const separator = chosenIndices.length > 0 ? 1 : 0
    const remaining = bodyBudget - usedChars - separator
    if (remaining <= 0) break
    if (line.length > remaining) {
      const mark = '… [truncated]'
      const limit = Math.floor(remaining / 2)
      if (limit <= mark.length) continue
      cleanedLines[idx] = line.slice(0, limit - mark.length) + mark
    }
    chosenIndices.push(idx)
    usedChars += separator + cleanedLines[idx]!.length
  }

  // Always print chosen lines in their original file order.
  chosenIndices.sort((a, b) => a - b)
  const chosenSet = new Set(chosenIndices)
  const omittedResultCount = resultIndices.filter(i => !chosenSet.has(i)).length
  const parts = [
    headerPrefix(chosenIndices.length),
    ...chosenIndices.map(i => cleanedLines[i]!),
    ...(omittedResultCount > 0 ? [`${omittedResultCount} more result lines not shown`] : []),
  ]

  return parts.join('\n')
}

export const defaultCommitRunsReader: CommitRunsReader = async (repo, commitRef) => {
  let fullSha = commitRef.trim()
  if (!/^[0-9a-f]{40}$/i.test(fullSha)) {
    const { stdout: resolved } = await execFileAsync(
      'gh',
      ['api', `/repos/${repo}/commits/${fullSha}`, '--jq', '.sha'],
      { timeout: GITHUB_READ_TIMEOUT_MS },
    )
    fullSha = resolved.trim()
    if (!fullSha) {
      throw new Error(`Could not resolve commit ${commitRef} in ${repo}`)
    }
  }
  const { stdout } = await execFileAsync(
    'gh',
    [
      'run', 'list',
      '--commit', fullSha,
      '--repo', repo,
      '--limit', '20',
      '--json', 'attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,startedAt,status,url,workflowName',
    ],
    { timeout: GITHUB_READ_TIMEOUT_MS },
  )
  const rows = JSON.parse(stdout) as Array<{
    databaseId?: number | string
    workflowName?: string | null
    name?: string | null
    displayTitle?: string | null
    event?: string | null
    headBranch?: string | null
    headSha?: string | null
    attempt?: number | null
    status?: string | null
    conclusion?: string | null
    startedAt?: string | null
    createdAt?: string | null
    url?: string | null
  }>
  return {
    commitSha: fullSha,
    runs: Array.isArray(rows)
      ? rows.map(row => ({
        runId: String(row.databaseId ?? ''),
        workflowName: row.workflowName ?? row.name ?? null,
        displayTitle: row.displayTitle ?? null,
        event: row.event ?? null,
        headBranch: row.headBranch ?? null,
        headSha: row.headSha ?? fullSha,
        attempt: typeof row.attempt === 'number' ? row.attempt : null,
        status: row.status ?? 'unknown',
        conclusion: row.conclusion ?? null,
        startedAt: row.startedAt ?? row.createdAt ?? null,
        createdAt: row.createdAt ?? null,
        url: row.url ?? null,
      })).filter(r => Boolean(r.runId))
      : [],
  }
}

type EvidenceScope = string[] | 'card'
type LinkOrigin = { body: string; created_at: string; scope: EvidenceScope }

function collectOrderedPullUrls(
  origins: LinkOrigin[],
  request?: LinkOrigin,
): Array<{ repo: string; number: string; url: string; criterionIds: EvidenceScope }> {
  const found: Array<{ repo: string; number: string; url: string; criterionIds: EvidenceScope }> = []
  const addFromText = (text: string, criterionIds: EvidenceScope, onlyExisting = false) => {
    for (const match of text.matchAll(PR_URL_RE)) {
      const repo = match[1]!
      const number = match[2]!
      const existing = found.find(pr => pr.repo === repo && pr.number === number)
      if (existing) {
        if (existing.criterionIds === 'card') existing.criterionIds = criterionIds
        continue
      }
      if (onlyExisting || (!request && found.length >= MAX_PRS_PER_CARD)) continue
      found.push({
        repo,
        number,
        url: `https://github.com/${repo}/pull/${number}`,
        criterionIds,
      })
    }
  }

  if (request) addFromText(request.body, request.scope)
  for (const origin of origins) addFromText(origin.body, origin.scope, !!request)
  return found
}

interface OrderedRunTarget {
  repo: string
  runId: string
  jobIds: string[]
  url: string
  criterionIds: EvidenceScope
}

function collectOrderedRunUrls(
  origins: LinkOrigin[],
  request?: LinkOrigin,
): OrderedRunTarget[] {
  const found: OrderedRunTarget[] = []
  const byKey = new Map<string, OrderedRunTarget>()
  const addFromText = (text: string, criterionIds: EvidenceScope, onlyExisting = false) => {
    for (const match of text.matchAll(RUN_URL_RE)) {
      const repo = match[1]!
      const runId = match[2]!
      const jobId = match[3] ?? null
      const key = `${repo}#${runId}`
      const existing = byKey.get(key)
      if (existing) {
        if (existing.criterionIds === 'card') existing.criterionIds = criterionIds
        if (!onlyExisting && jobId && !existing.jobIds.includes(jobId)) existing.jobIds.push(jobId)
        continue
      }
      if (onlyExisting) continue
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

  if (request) addFromText(request.body, request.scope)
  for (const origin of origins) addFromText(origin.body, origin.scope, !!request)
  return found
}

interface OpenedPull {
  repo: string
  mergeCommit: string | null
  mergedAt: string | null
  criterionIds: EvidenceScope
}

interface CommitTarget {
  criterionIds: EvidenceScope
  repo: string
  sha: string
  mergedAt: string | null
  source: 'pr_merge' | 'comment'
}

function extractCommitTargets(
  recentComments: LinkOrigin[],
  openedPrs: OpenedPull[],
  request?: LinkOrigin,
): CommitTarget[] {
  const targets: CommitTarget[] = []
  const defaultRepos = [...new Set(openedPrs.map(p => p.repo))]
  const mergedAtByRepo = new Map<string, string | null>()
  for (const pr of openedPrs) {
    if (pr.mergedAt && !mergedAtByRepo.has(pr.repo)) mergedAtByRepo.set(pr.repo, pr.mergedAt)
  }

  const addCommit = (repo: string, rawSha: string, mergedAt: string | null, source: 'pr_merge' | 'comment', criterionIds: EvidenceScope) => {
    const sha = rawSha.toLowerCase()
    const existing = targets.find(t => t.repo === repo && (t.sha.startsWith(sha) || sha.startsWith(t.sha)))
    if (existing) {
      if (existing.criterionIds === 'card') existing.criterionIds = criterionIds
      return
    }
    targets.push({ repo, sha, mergedAt, source, criterionIds })
  }

  // 1. Merge commit of each opened PR
  for (const pr of openedPrs) {
    if (pr.mergeCommit) {
      addCommit(pr.repo, pr.mergeCommit, pr.mergedAt, 'pr_merge', pr.criterionIds)
    }
  }

  // 2. Commits named in comments (newest comments first) and request
  const scanText = ({ body: text, scope }: LinkOrigin) => {
    for (const match of text.matchAll(COMMIT_URL_RE)) {
      const repo = match[1]!
      addCommit(repo, match[2]!, mergedAtByRepo.get(repo) ?? null, 'comment', scope)
    }
    if (defaultRepos.length === 0) return
    const stripped = text.replace(COMMIT_URL_RE, '').replace(PR_URL_RE, '').replace(RUN_URL_RE, '')
    for (const re of [PREFIXED_COMMIT_RE, STANDALONE_COMMIT_RE]) {
      for (const match of stripped.matchAll(re)) {
        const sha = match[1]!
        for (const repo of defaultRepos) {
          addCommit(repo, sha, mergedAtByRepo.get(repo) ?? null, 'comment', scope)
        }
      }
    }
  }

  if (request) scanText(request)
  const newestComments = [...recentComments].sort((a, b) => {
    const ta = Date.parse(a.created_at)
    const tb = Date.parse(b.created_at)
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
    return 0
  })
  for (const c of newestComments) {
    if (c.body) scanText(c)
  }

  return targets.slice(0, MAX_COMMITS_PER_CARD)
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'card', 'work',
  'check', 'checks', 'test', 'tests', 'when', 'done', 'should', 'must', 'ensure',
])

function extractCardMatchTokens(
  packet: ReviewPacket,
  cardDescription?: string | null,
): Set<string> {
  const corpus = [
    packet.card_title,
    cardDescription ?? '',
    ...packet.plan.map(p => p.outcome.expect),
  ].join(' ').toLowerCase()
  const tokens = new Set<string>()
  for (const token of corpus.matchAll(/\b[a-z0-9][a-z0-9_-]{2,}\b/g)) {
    const word = token[0]
    if (!STOP_WORDS.has(word)) tokens.add(word)
  }
  return tokens
}

function scoreWorkflowMatch(workflowName: string | null, displayTitle: string | null, cardTokens: Set<string>): number {
  const hay = `${workflowName ?? ''} ${displayTitle ?? ''}`.toLowerCase()
  if (!hay.trim() || cardTokens.size === 0) return 0
  let score = 0
  for (const token of cardTokens) {
    if (hay.includes(token)) score++
  }
  return score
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
  recentComments: LinkOrigin[],
  allowedProjects: ReadonlySet<string>,
  evidenceOrigins: LinkOrigin[],
  prose: LinkOrigin[],
  cardLinks?: RawCardLink[],
  request?: string,
) {
  const cardScopes = new Map<string, EvidenceScope>()
  const ordered: string[] = []
  const seen = new Set<string>(request ? [] : [packet.card_key])
  const citedCommentIds = new Set<string>()

  const pushKeys = (text: string, scope: EvidenceScope, excludeCardKey = packet.card_key) => {
    for (const key of extractKeysInOrder(excludeCardKey, text, allowedProjects)) {
      if (scope !== 'card') cardScopes.set(key, scope)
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
    pushKeys(cleanRequest, 'card', '')
    scanComments(cleanRequest)
    if (!ordered.length && citedCommentIds.size) ordered.push(packet.card_key)
    return { keys: ordered, allNamedKeys: ordered, citedCommentIds, cardScopes }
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
        pushKeys(stmt, comment.scope)
      }
    }
  }

  const undatedTexts = [
    ...packet.findings.map(f => ({ body: f.note, scope: [f.criterion_id] })),
    ...evidenceOrigins, ...prose,
  ]
  for (const { body: text, scope } of undatedTexts) {
    if (!text) continue
    scanComments(text)
    const statements = splitStatements(text).reverse()
    for (const stmt of statements) {
      if (FOLLOW_UP_STATEMENT_RE.test(stmt)) {
        pushKeys(stmt, scope)
      }
    }
  }

  // Tier 1b: Jira's own links when present
  for (const link of cardLinks ?? []) {
    if (link.target_key) pushKeys(link.target_key, link.criterion_ids?.length ? link.criterion_ids : 'card')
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
    pushKeys(criterionText, [criterion.criterion_id])
    scanComments(criterionText)
  }

  // Tier 3: The rest (evidence, related_cards, remaining comments, description, contract)
  for (const origin of evidenceOrigins) pushKeys(origin.body, origin.scope)
  for (const rel of packet.related_cards) pushKeys(rel.key, Array.isArray(rel.criterion_ids) && rel.criterion_ids.length ? rel.criterion_ids : 'card')
  for (const origin of [...recentComments, ...prose]) pushKeys(origin.body, origin.scope)

  return {
    keys: ordered.slice(0, MAX_LINKED_CARDS),
    allNamedKeys: ordered,
    cardScopes,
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

function isCandidateTextAttachment(att: AttachmentMeta): boolean {
  if (/^tinstar-contract-/i.test(att.filename)) return false
  return TEXT_FILE_EXTENSIONS.test(att.filename.trim())
}

function isCandidateVideoAttachment(att: AttachmentMeta): boolean {
  const mime = (att.mime_type ?? '').toLowerCase().split(';')[0]!.trim()
  return VIDEO_EXTENSIONS.test(att.filename.trim()) || mime.startsWith('video/')
}

function recordingFileLooksPlayable(path: string): boolean {
  const fd = openSync(path, 'r')
  try {
    const header = Buffer.alloc(16)
    const n = readSync(fd, header, 0, 16, 0)
    if (n >= 8 && header.subarray(4, 8).toString('ascii') === 'ftyp') return true
    if (n >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return true
    return false
  } finally {
    closeSync(fd)
  }
}

function isNamedPicture(att: AttachmentMeta, corpusLower: string): boolean {
  const fileLower = att.filename.trim().toLowerCase()
  if (fileLower && corpusLower.includes(fileLower)) return true
  const idClean = att.id.trim().toLowerCase()
  if (!idClean) return false
  const escapedId = idClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`(?:attachment[_ ]?(?:id)?|picture|image|pic)\\s*[:=#]?\\s*#?${escapedId}\\b`, 'i').test(corpusLower)) {
    return true
  }
  if (new RegExp(`#${escapedId}\\b`, 'i').test(corpusLower)) {
    return true
  }
  if (idClean.length >= 3 && new RegExp(`\\b${escapedId}\\b`, 'i').test(corpusLower)) {
    return true
  }
  return false
}

function decodeValidUtf8Text(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0 || bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

export interface EvidenceOpenerDeps {
  allowedProjects?: ReadonlySet<string>
  recentComments?: RawWorkComment[]
  pullReader?: PullReader
  runReader?: RunReader
  commitRunsReader?: CommitRunsReader
  jobLogReader?: JobLogReader
  jiraReader?: JiraCardReader
  serverUrl?: string | null
  serverToken?: string | null
  attachmentReader?: AttachmentReader
  recordingRead?: RecordingReadOptions
}

/**
 * Every opened item records exact provenance (`opened_scope`) so metadata-only
 * reads never masquerade as behavioral proof.
 */
export function createReadOnlyEvidenceOpener(deps: EvidenceOpenerDeps = {}): IndependentCheckHandler {
  const pullReader = deps.pullReader ?? defaultPullReader
  const runReader = deps.runReader ?? defaultRunReader
  const commitRunsReader = deps.commitRunsReader ?? (deps.pullReader ? undefined : defaultCommitRunsReader)
  const jobLogReader = deps.jobLogReader ?? (deps.runReader ? undefined : defaultJobLogReader)
  const jiraReader = deps.jiraReader
  const serverUrl = deps.serverUrl?.trim() || null
  const attachmentReader = deps.attachmentReader
    ?? (serverUrl ? createHttpAttachmentReader(serverUrl, deps.serverToken) : null)
  const recordingRead = deps.recordingRead ?? {}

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
    const requestText = request?.replace(PR_URL_RE, '').replace(RUN_URL_RE, '') ?? ''
    const wantsPull = /\b(?:PRs?|pull requests?|diffs?)\b/i.test(requestText)
    const wantsRun = WANTS_RUN_RE.test(requestText)
    const wantsCard = WANTS_CARD_RE.test(requestText)
    const wantsPicture = WANTS_PICTURE_RE.test(requestText)
    const requestedRecordingNames = requestedRecordingFilenames(requestText)
    const wantsRecording = WANTS_RECORDING_RE.test(requestText) || requestedRecordingNames.length > 0
    const textRequestCorpus = wantsRecording
      ? requestedRecordingNames.reduce(
        (corpus, name) => corpus.replaceAll(name, ' '),
        requestText.replace(WANTS_RECORDING_RE, ' ').replace(/\battachments?\b/gi, ' '),
      )
      : requestText
    const wantsTextFile = WANTS_TEXT_FILE_RE.test(textRequestCorpus)
    const linkedEvidence = /\blinked evidence\b/i.test(requestText)

    const newEvidence: EvidenceItem[] = []
    const unavailableSources: UnavailableSourceNotice[] = []
    const openedImages: OpenedImageAttachment[] = []
    const openedTextFiles: OpenedTextAttachment[] = []
    const openedCardKeys = new Set<string>()
    const allCriteria = packet.plan.map(c => c.criterion_id)
    const matchIds = criterionMatcher(new Set(allCriteria))
    const originScope = (text: string, ids?: unknown): EvidenceScope => {
      const targets = Array.isArray(ids) && ids.length ? ids.filter(id => typeof id === 'string') : matchIds(text)
      return targets.length ? targets : 'card'
    }
    const requestScope = originScope(request ?? '', openEvidenceRequest?.criterion_ids)
    const requestOrigin = request ? { body: request, scope: requestScope, created_at: '' } : undefined
    const evidenceScope = (scope: EvidenceScope) => {
      if (requestScope !== 'card') {
        return { criterion_ids: scope === 'card' ? requestScope : scope.filter(id => requestScope.includes(id)) }
      }
      return scope === 'card' ? { criterion_ids: allCriteria, card_wide: true } : { criterion_ids: scope }
    }
    const attachmentScope = (att: AttachmentMeta, text = '') => {
      const item = packet.evidence.find(e => e.source.kind === 'jira_attachment' && e.source.id === att.id)
      return originScope(att.filename + '\n' + text, item?.criterion_ids.length ? item.criterion_ids : att.criterion_ids)
    }
    let videoRecordingCount = 0
    let pictureSelectionSummary: string | null = null
    let recordingNotes: string | null = null

    // List attachments once (if configured) and open up to MAX_TEXT_FILES_PER_CARD text files first
    // so links inside worker-supplied text files to PRs, commits, or runs are followed like comments.
    const shouldListAttachments = Boolean(attachmentReader && cardId)
      && (!openEvidenceRequest || wantsPicture || wantsRecording || wantsTextFile || linkedEvidence)
    let sortedAttachments: AttachmentMeta[] | null = null
    if (shouldListAttachments && attachmentReader && cardId) {
      try {
        const rawList = await attachmentReader.list(cardId)
        sortedAttachments = [...rawList].sort((a, b) => {
          const ta = Date.parse(a.created_at ?? '')
          const tb = Date.parse(b.created_at ?? '')
          if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
          if (Number.isFinite(tb) && !Number.isFinite(ta)) return 1
          if (Number.isFinite(ta) && !Number.isFinite(tb)) return -1
          return Number(b.id) - Number(a.id)
        })
      } catch (error) {
        unavailableSources.push({
          source: `attachments:${packet.card_key}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not list card attachments',
          blocked_action: 'read-only card attachment inspection',
        })
      }
    }

    const textAttachmentComments: LinkOrigin[] = []
    const shouldFetchTextFiles = Boolean(sortedAttachments && cardId)
      && (!openEvidenceRequest || wantsTextFile || linkedEvidence)
    if (shouldFetchTextFiles && sortedAttachments && attachmentReader && cardId) {
      let remainingTextBudget = MAX_TOTAL_TEXT_ATTACHMENT_CHARS
      for (const att of sortedAttachments) {
        if (!isCandidateTextAttachment(att)) continue
        if (openedTextFiles.length >= MAX_TEXT_FILES_PER_CARD) {
          unavailableSources.push({
            source: `attachment:${att.id}:${att.filename}`,
            reason: `Text file not opened: exceeded ${MAX_TEXT_FILES_PER_CARD}-file limit per card`,
            blocked_action: 'read-only text attachment inspection',
          })
          continue
        }
        if (typeof att.size === 'number' && att.size > MAX_TEXT_ATTACHMENT_BYTES) {
          unavailableSources.push({
            source: `attachment:${att.id}:${att.filename}`,
            reason: `Text file exceeds 200 KB limit (${att.size} bytes > ${MAX_TEXT_ATTACHMENT_BYTES} bytes)`,
            blocked_action: 'read-only text attachment inspection',
          })
          continue
        }
        try {
          const bytes = await attachmentReader.download(cardId, att.id, MAX_TEXT_ATTACHMENT_BYTES)
          if (bytes.byteLength === 0 || bytes.byteLength > MAX_TEXT_ATTACHMENT_BYTES) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: bytes.byteLength === 0
                ? 'Text attachment is empty'
                : `Text file exceeds 200 KB limit (${bytes.byteLength} bytes > ${MAX_TEXT_ATTACHMENT_BYTES} bytes)`,
              blocked_action: 'read-only text attachment inspection',
            })
            continue
          }
          const decoded = decodeValidUtf8Text(bytes)
          if (decoded === null) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: 'Attachment content is not valid UTF-8 text (binary or contains NUL bytes)',
              blocked_action: 'read-only text attachment inspection',
            })
            continue
          }
          const masked = maskLogSecrets(decoded)
          const totalChars = masked.length
          const allowedForFile = Math.min(MAX_TEXT_ATTACHMENT_CHARS, remainingTextBudget)
          if (allowedForFile <= 0) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: `Text file skipped: exceeded ${MAX_TOTAL_TEXT_ATTACHMENT_CHARS}-character total budget (cut, 0 of ${totalChars} characters shown)`,
              blocked_action: 'read-only text attachment inspection',
            })
            continue
          }
          const shownContent = totalChars > allowedForFile ? masked.slice(0, allowedForFile) : masked
          const truncatedNotice = totalChars > allowedForFile
            ? `cut, ${shownContent.length} of ${totalChars} characters shown`
            : null
          remainingTextBudget = Math.max(0, remainingTextBudget - shownContent.length)

          const fileNumber = openedTextFiles.length + 1
          const evidenceId = `opened-text-attachment-${att.id}`
          const baseAttachmentUrl = serverUrl
            ? `${serverUrl.replace(/\/+$/, '')}/api/reconciliation/attachments?card_id=${encodeURIComponent(cardId)}&attachment_id=${encodeURIComponent(att.id)}`
            : null

          const scope = attachmentScope(att, masked)
          textAttachmentComments.push({ created_at: att.created_at ?? '', body: masked, scope })
          openedTextFiles.push({
            attachmentId: att.id,
            number: fileNumber,
            filename: att.filename,
            createdAt: att.created_at ?? null,
            author: att.author ?? null,
            bytes: bytes.byteLength,
            totalChars,
            shownChars: shownContent.length,
            truncatedNotice,
            content: shownContent,
            evidenceId,
          })

          const labelHeader = `Text file #${fileNumber}: ${att.filename} (date: ${att.created_at ?? 'unknown'}, author: ${att.author ?? 'unknown'}, supplied by the worker${truncatedNotice ? `, ${truncatedNotice}` : ''})`
          const fullCaption = `${labelHeader}\n${shownContent}${truncatedNotice ? `\n[${truncatedNotice}]` : ''}`
          newEvidence.push(evidenceItemSchema.parse({
            evidence_id: evidenceId,
            ...evidenceScope(scope),
            source: {
              kind: 'text_attachment_readback',
              id: `attachment:${att.id}`,
              url: baseAttachmentUrl,
            },
            captured_at: normalizeIsoTimestamp(att.created_at),
            environment: 'jira-attachment-read-only',
            role: 'inspector-attachment-reader',
            build_revision: packet.build.revision,
            reported_by: 'inspector:attachment',
            access: { status: 'available', reason: null },
            media: chunkCaptionMedia('text_attachment', baseAttachmentUrl, fullCaption),
            opened_scope: 'text_attachment_readback',
            attachment_id: att.id,
            attachment_filename: att.filename,
            attachment_created_at: att.created_at ?? null,
            attachment_author: att.author ?? null,
            supplied_by: 'worker',
            ...(truncatedNotice ? { truncated_notice: truncatedNotice } : {}),
          }))
        } catch (error) {
          unavailableSources.push({
            source: `attachment:${att.id}:${att.filename}`,
            reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not read text attachment',
            blocked_action: 'read-only text attachment inspection',
          })
        }
      }
    }

    const linkSearchComments: LinkOrigin[] = comments.map(c => {
      const item = packet.evidence.find(e => e.source.kind === 'jira_comment' && e.source.id === c.id)
      const body = c.body ?? ''
      return { body, created_at: c.created_at, scope: originScope(body, item?.criterion_ids.length ? item.criterion_ids : c.criterion_ids) }
    }).concat(textAttachmentComments)
    const evidenceOrigins = packet.evidence.map(item => {
      const body = [item.source.url, ...item.media.flatMap(m => [m.url, m.caption])].join('\n')
      return { body, created_at: item.captured_at, scope: originScope(body, item.criterion_ids) }
    })
    const prose = [cardDescription, contractText].flatMap(body =>
      body ? [{ body, created_at: '', scope: originScope(body) }] : [])
    const pullOrigins = [...evidenceOrigins, ...linkSearchComments, ...prose]
    const newestFirst = (a: LinkOrigin, b: LinkOrigin) => Date.parse(b.created_at) - Date.parse(a.created_at)
    const runOrigins = [...linkSearchComments].sort(newestFirst).concat([...evidenceOrigins].sort(newestFirst), prose)
    const prs = collectOrderedPullUrls(pullOrigins, requestOrigin)
    const runs = collectOrderedRunUrls(runOrigins, requestOrigin)
    const projects = new Set([
      ...cardProjects([packet.card_key]),
      ...(deps.allowedProjects ?? []),
      ...cardProjects((cardLinks ?? []).map(l => l.target_key ?? '').filter(Boolean)),
    ])
    const collectCards = (text?: string) => collectLinkedCardKeys(
      packet, linkSearchComments, projects, evidenceOrigins, prose, cardLinks, text,
    )
    const linkedCards = collectCards()
    const { cardScopes } = linkedCards
    const { keys: selectedKeys, allNamedKeys, citedCommentIds } = request ? collectCards(request) : linkedCards
    const keys = [...selectedKeys]

    if (!prs.length && (wantsPull || linkedEvidence)) {
      prs.push(...collectOrderedPullUrls(pullOrigins))
    }
    if (!runs.length && (wantsRun || linkedEvidence)) {
      runs.push(...collectOrderedRunUrls(runOrigins))
    }
    if (!keys.length && (wantsCard || linkedEvidence)) {
      keys.push(...linkedCards.keys)
    }
    const missingNamedRecording = requestedRecordingNames.some(name =>
      !(sortedAttachments ?? []).some(att => isCandidateVideoAttachment(att) && att.filename === name))
    const missingTarget = (wantsPull && !prs.length) || (wantsRun && !runs.length) || (wantsCard && !keys.length)
      || missingNamedRecording
    const noTarget = openEvidenceRequest
      && !prs.length
      && !runs.length
      && !keys.length
      && !(wantsPicture && attachmentReader && cardId)
      && !(wantsRecording && attachmentReader && cardId)
      && !(wantsTextFile && attachmentReader && cardId)
    if (noTarget && missingCriterionIds.length) {
      prs.push(...collectOrderedPullUrls(pullOrigins))
      runs.push(...collectOrderedRunUrls(runOrigins))
      keys.push(...linkedCards.keys)
    }

    // 1. Open up to MAX_PRS_PER_CARD pull requests
    const namedFileCorpus = [
      request ?? '',
      packet.card_title,
      cardDescription ?? '',
      contractText ?? '',
      ...linkSearchComments.map(c => c.body ?? ''),
      ...packet.plan.map(p => `${p.outcome.expect} ${p.proof_required}`),
      ...packet.findings.map(f => f.note),
    ].join('\n')

    const selectedPrs = prs.slice(0, MAX_PRS_PER_CARD)
    let remainingTotalDiffBudget = MAX_TOTAL_DIFF_CHARS
    const openedPrMeta: OpenedPull[] = []
    const prLastCommits = new Map<string, Set<string>>()

    for (let prIdx = 0; prIdx < selectedPrs.length; prIdx++) {
      const pr = selectedPrs[prIdx]!
      try {
        const readback = await pullReader(pr.repo, pr.number)
        const mergeCommit = readback.mergeCommit ?? null
        const mergedAt = readback.mergedAt ?? null
        const lastCommit = readback.lastCommit ?? null
        const mergedBy = readback.mergedBy ?? null
        openedPrMeta.push({ repo: pr.repo, mergeCommit, mergedAt, criterionIds: pr.criterionIds })
        if (lastCommit) {
          const set = prLastCommits.get(pr.repo) ?? new Set<string>()
          set.add(lastCommit.toLowerCase())
          prLastCommits.set(pr.repo, set)
        }

        const prBudget = Math.floor(remainingTotalDiffBudget / (selectedPrs.length - prIdx))
        const diffSelection = readback.diffText
          ? selectPrioritizedDiff(readback.diffText, prBudget, namedFileCorpus)
          : { diff: '', includedWholeFiles: [], cutFiles: [], omittedFiles: [] }
        if (diffSelection.diff) {
          remainingTotalDiffBudget = Math.max(0, remainingTotalDiffBudget - diffSelection.diff.length)
        }

        if (readback.diffText && readback.diffUnreadReason) {
          const covered = new Set([...diffSelection.includedWholeFiles, ...diffSelection.cutFiles, ...diffSelection.omittedFiles])
          diffSelection.omittedFiles.push(...readback.changedFiles.filter(path => !covered.has(path)))
        }
        const hasDiffAndChecks = Boolean(readback.diffText && !readback.diffUnreadReason && readback.checksText)
        const openedScope = hasDiffAndChecks ? 'pr_full_readback' : 'pr_metadata_only'
        const boundedViewText = clip(readback.viewText, MAX_PR_VIEW_CHARS)
        const media: EvidenceItem['media'] = [
          ...(boundedViewText ? chunkCaptionMedia('pr_view', pr.url, boundedViewText) : []),
        ]
        if (readback.viewUnreadReason) {
          unavailableSources.push({
            source: `github:${pr.repo}#${pr.number}:overview`,
            reason: clip(readback.viewUnreadReason, 1000) || 'Could not read the pull request overview',
            blocked_action: 'read-only PR overview',
          })
          media.push(...chunkCaptionMedia(
            'pr_view_unread',
            pr.url,
            `The pull request overview could not be read: ${readback.viewUnreadReason}`,
          ))
        }
        if (mergeCommit || mergedAt || lastCommit || mergedBy) {
          const mergeMetaParts = [
            `Merge commit: ${mergeCommit ?? 'none'}`,
            `Merged at: ${mergedAt ?? 'not merged'}`,
            lastCommit ? `Last branch commit: ${lastCommit}` : null,
            mergedBy ? `Merged by: ${mergedBy}` : null,
          ].filter(Boolean)
          media.push({
            kind: 'pr_merge',
            url: pr.url,
            caption: clip(mergeMetaParts.join(' | '), MAX_CAPTION_CHARS),
          })
        }
        if (readback.checksText) {
          media.push(...chunkCaptionMedia('pr_checks', pr.url, clip(readback.checksText, MAX_CHECKS_CHARS)))
        }
        if (readback.diffUnreadReason) {
          const unreadParts = [
            readback.diffUnreadReason,
            readback.changedFilesPartial && readback.changedFileCount
              ? `The changed-file list is partial: GitHub returned ${readback.changedFiles.length} of ${readback.changedFileCount} files`
              : readback.changedFilesPartial ? 'The changed-file list may be partial' : null,
          ].filter(Boolean)
          media.push(...chunkCaptionMedia('pr_diff_unread', pr.url, unreadParts.join('. ')))
        }
        if (readback.changedFiles.length > 0) {
          media.push(...chunkCaptionMedia(
            'changed_files',
            pr.url,
            `Changed files (${readback.changedFiles.length}${readback.changedFilesPartial && readback.changedFileCount ? ` of ${readback.changedFileCount}` : ''}): ${readback.changedFiles.join(', ')}`,
          ))
        } else if (readback.diffUnreadReason) {
          media.push(...chunkCaptionMedia(
            'changed_files',
            pr.url,
            'Changed-file list is unavailable because the pull request change could not be read',
          ))
        }
        if (diffSelection.cutFiles.length > 0 || diffSelection.omittedFiles.length > 0) {
          const coverageParts = [
            diffSelection.includedWholeFiles.length > 0
              ? `Included whole files (${diffSelection.includedWholeFiles.length}): ${diffSelection.includedWholeFiles.join(', ')}`
              : 'Included whole files: none',
            diffSelection.cutFiles.length > 0
              ? `Cut (truncated) diff files (${diffSelection.cutFiles.length}): ${diffSelection.cutFiles.join(', ')}`
              : null,
            diffSelection.omittedFiles.length > 0
              ? `Left-out (omitted) diff files (${diffSelection.omittedFiles.length}): ${diffSelection.omittedFiles.join(', ')}`
              : null,
          ].filter(Boolean).join(' | ')
          media.push(...chunkCaptionMedia('pr_diff_coverage', pr.url, coverageParts))
        }
        if (diffSelection.diff) {
          media.push(...chunkCaptionMedia('pr_diff', pr.url, diffSelection.diff))
        }

        newEvidence.push(evidenceItemSchema.parse({
          evidence_id: `opened-pr-${pr.repo}-${pr.number}`,
          ...evidenceScope(pr.criterionIds),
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
          media,
          opened_scope: openedScope,
          changed_files: readback.changedFiles,
          merge_commit: mergeCommit,
          merged_at: mergedAt,
          ...(lastCommit ? { last_commit: lastCommit } : {}),
          ...(mergedBy ? { merged_by: mergedBy } : {}),
          cut_diff_files: diffSelection.cutFiles,
          omitted_diff_files: readback.diffText ? diffSelection.omittedFiles : readback.changedFiles,
        }))
      } catch (error) {
        unavailableSources.push({
          source: `github:${pr.repo}#${pr.number}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not open requested PR proof',
          blocked_action: 'read-only PR inspection',
        })
      }
    }

    // 1b. Follow PR merge commits and commits named in comments (at most MAX_COMMITS_PER_CARD)
    const repoMergeMs = new Map<string, number>()
    let latestMergeMs = NaN
    for (const prMeta of openedPrMeta) {
      if (!prMeta.mergedAt) continue
      const ms = Date.parse(prMeta.mergedAt)
      if (!Number.isFinite(ms)) continue
      const prev = repoMergeMs.get(prMeta.repo)
      if (prev === undefined || ms > prev) repoMergeMs.set(prMeta.repo, ms)
      if (!Number.isFinite(latestMergeMs) || ms > latestMergeMs) latestMergeMs = ms
    }

    const commitDiscoveredRuns: Array<OrderedRunTarget & {
      workflowName: string | null
      displayTitle: string | null
      startedAt: string | null
      headSha: string | null
    }> = []

    const shouldFollowCommits = Boolean(commitRunsReader) && (!openEvidenceRequest || wantsRun || linkedEvidence)
    if (shouldFollowCommits && commitRunsReader) {
      const commitTargets = extractCommitTargets([...linkSearchComments, ...evidenceOrigins], openedPrMeta, requestOrigin)
      const resolvedSeen = new Set<string>()
      for (const target of commitTargets) {
        try {
          const readback = await commitRunsReader(target.repo, target.sha)
          const fullKey = `${target.repo}@${readback.commitSha.toLowerCase()}`
          if (resolvedSeen.has(fullKey)) continue
          resolvedSeen.add(fullKey)

          const mergeMs = repoMergeMs.get(target.repo) ?? latestMergeMs
          const lastCommitSet = prLastCommits.get(target.repo)
          const runLines = readback.runs.map(r => {
            const start = r.startedAt ?? r.createdAt
            const startMs = start ? Date.parse(start) : NaN
            const beforeMerge = Number.isFinite(mergeMs) && Number.isFinite(startMs) && startMs < mergeMs
            const sha = r.headSha ?? readback.commitSha
            const isPrLastCommit = Boolean(sha && lastCommitSet?.has(sha.toLowerCase()))
            if (r.runId) {
              commitDiscoveredRuns.push({
                repo: target.repo,
                runId: r.runId,
                jobIds: [],
                url: r.url ?? `https://github.com/${target.repo}/actions/runs/${r.runId}`,
                criterionIds: target.criterionIds,
                workflowName: r.workflowName,
                displayTitle: r.displayTitle,
                startedAt: start,
                headSha: sha,
              })
            }
            return [
              `- ${r.workflowName ?? r.displayTitle ?? 'unknown-workflow'}`,
              `event=${r.event ?? 'unknown'}`,
              `branch=${r.headBranch ?? 'unknown'}`,
              `attempt=${r.attempt ?? 1}${(r.attempt ?? 1) > 1 ? ' (rerun > 1)' : ''}`,
              `result=${r.conclusion ?? r.status}`,
              `start=${start ?? 'unknown'}${beforeMerge ? ' [before the merge]' : ''}${isPrLastCommit ? ' [last commit of the pull request]' : ''}`,
              r.url ?? `https://github.com/${target.repo}/actions/runs/${r.runId}`,
            ].join(' | ')
          })

          const summaryCaption = runLines.length > 0
            ? `Runs for commit ${readback.commitSha} (${runLines.length}):\n${runLines.join('\n')}`
            : `Runs for commit ${readback.commitSha}: none found`

          newEvidence.push(evidenceItemSchema.parse({
            evidence_id: `opened-commit-${target.repo}-${readback.commitSha.slice(0, 12)}`,
            ...evidenceScope(target.criterionIds),
            source: {
              kind: 'commit_runs_readback',
              id: `${target.repo}@${readback.commitSha}`,
              url: `https://github.com/${target.repo}/commit/${readback.commitSha}`,
            },
            captured_at: new Date().toISOString(),
            environment: 'github-read-only',
            role: 'inspector-gh',
            build_revision: packet.build.revision,
            reported_by: 'inspector:gh',
            access: { status: 'available', reason: null },
            media: chunkCaptionMedia('commit_runs', `https://github.com/${target.repo}/commit/${readback.commitSha}`, summaryCaption),
            opened_scope: 'commit_runs_readback',
            commit_sha: readback.commitSha,
          }))
        } catch (error) {
          unavailableSources.push({
            source: `github-commit:${target.repo}@${target.sha}`,
            reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not resolve commit or list runs',
            blocked_action: 'read-only commit runs inspection',
          })
        }
      }
    }

    // 2. Rank and open up to MAX_RUNS_PER_CARD GitHub Actions runs (one read each)
    const cardTokens = extractCardMatchTokens(packet, cardDescription)
    type RunCandidate = OrderedRunTarget & {
      citedOrder: number | null
      workflowName: string | null
      displayTitle: string | null
      startedAt: string | null
      headSha: string | null
    }
    const runCandidates = new Map<string, RunCandidate>()
    runs.forEach((run, idx) => {
      runCandidates.set(`${run.repo}#${run.runId}`, {
        ...run,
        citedOrder: idx,
        workflowName: null,
        displayTitle: null,
        startedAt: null,
        headSha: null,
      })
    })
    for (const cRun of commitDiscoveredRuns) {
      const key = `${cRun.repo}#${cRun.runId}`
      const existing = runCandidates.get(key)
      if (existing) {
        if (existing.criterionIds === 'card') existing.criterionIds = cRun.criterionIds
        existing.workflowName ??= cRun.workflowName
        existing.displayTitle ??= cRun.displayTitle
        existing.startedAt ??= cRun.startedAt
        existing.headSha ??= cRun.headSha
      } else {
        runCandidates.set(key, {
          ...cRun,
          citedOrder: null,
        })
      }
    }

    // Cache opened runs so discovery reads are never repeated later.
    const openedRunCache = new Map<string, { ok: true; data: RunReadbackResult } | { ok: false; error: unknown }>()
    const readRunCached = async (candidate: RunCandidate) => {
      const key = `${candidate.repo}#${candidate.runId}`
      const cached = openedRunCache.get(key)
      if (cached) return cached
      try {
        const data = await runReader(candidate.repo, candidate.runId, candidate.jobIds[0] ?? null)
        candidate.workflowName ??= data.workflowName
        candidate.displayTitle ??= data.displayTitle
        candidate.startedAt ??= data.startedAt ?? data.createdAt
        candidate.headSha ??= data.headSha
        const entry = { ok: true as const, data }
        openedRunCache.set(key, entry)
        return entry
      } catch (error) {
        const entry = { ok: false as const, error }
        openedRunCache.set(key, entry)
        return entry
      }
    }

    // Discover workflow names for cited runs missing from commit listings when commit runs exist to match against.
    const hasUncitedCommitRuns = [...runCandidates.values()].some(c => c.citedOrder === null)
    if (hasUncitedCommitRuns) {
      const unknownCited = runs
        .map(r => runCandidates.get(`${r.repo}#${r.runId}`)!)
        .filter(c => !c.workflowName)
      for (const candidate of unknownCited.slice(0, MAX_WORKFLOW_DISCOVERY_READS)) {
        await readRunCached(candidate)
      }
    }

    const citedWorkflowNames = new Set<string>()
    for (const run of runs) {
      const wf = runCandidates.get(`${run.repo}#${run.runId}`)?.workflowName?.trim().toLowerCase()
      if (wf) citedWorkflowNames.add(wf)
    }

    const isPostMergeCandidate = (c: RunCandidate): boolean => {
      const mergeMs = repoMergeMs.get(c.repo) ?? latestMergeMs
      const startMs = c.startedAt ? Date.parse(c.startedAt) : NaN
      return Number.isFinite(mergeMs) && Number.isFinite(startMs) && startMs >= mergeMs
    }

    // (1) Post-merge runs matching a cited workflow, newest first, 1 per commit before a 2nd for the same commit
    const rawGroup1 = [...runCandidates.values()]
      .filter(c => {
        const wf = c.workflowName?.trim().toLowerCase()
        return Boolean(wf && citedWorkflowNames.has(wf) && isPostMergeCandidate(c))
      })
      .sort((a, b) => {
        const ta = a.startedAt ? Date.parse(a.startedAt) : 0
        const tb = b.startedAt ? Date.parse(b.startedAt) : 0
        if (ta !== tb) return tb - ta
        return (a.citedOrder ?? Number.MAX_SAFE_INTEGER) - (b.citedOrder ?? Number.MAX_SAFE_INTEGER)
      })

    const group1ByCommit = new Map<string, RunCandidate[]>()
    for (const c of rawGroup1) {
      const commitKey = c.headSha ? `${c.repo}@${c.headSha.toLowerCase()}` : `${c.repo}#${c.runId}`
      const bucket = group1ByCommit.get(commitKey) ?? []
      bucket.push(c)
      group1ByCommit.set(commitKey, bucket)
    }
    const group1RoundRobin: RunCandidate[] = []
    for (let round = 0; ; round++) {
      let added = false
      for (const bucket of group1ByCommit.values()) {
        if (round < bucket.length) {
          group1RoundRobin.push(bucket[round]!)
          added = true
        }
      }
      if (!added) break
    }

    // Always reserve at least 2 places for cited runs even if they ran before the merge.
    const citedReserve = runs
      .slice(0, 2)
      .map(r => runCandidates.get(`${r.repo}#${r.runId}`)!)
    const selectedRuns: RunCandidate[] = []
    const selectedRunKeys = new Set<string>()
    const reservedKeySet = new Set(citedReserve.map(r => `${r.repo}#${r.runId}`))

    for (const c of group1RoundRobin) {
      const key = `${c.repo}#${c.runId}`
      if (selectedRunKeys.has(key)) continue
      const unpickedReserved = [...reservedKeySet].filter(rk => !selectedRunKeys.has(rk)).length
      const slotsNeededAfterPick = reservedKeySet.has(key) ? unpickedReserved - 1 : unpickedReserved
      if (selectedRuns.length + 1 + slotsNeededAfterPick > MAX_RUNS_PER_CARD) continue
      selectedRuns.push(c)
      selectedRunKeys.add(key)
    }

    // (2) Cited runs themselves (reserved first, then remaining cited runs)
    for (const r of runs) {
      if (selectedRuns.length >= MAX_RUNS_PER_CARD) break
      const key = `${r.repo}#${r.runId}`
      if (selectedRunKeys.has(key)) continue
      const candidate = runCandidates.get(key)!
      selectedRuns.push(candidate)
      selectedRunKeys.add(key)
    }

    // (3) Present word match ranking for remaining candidates
    const fallbackRanked = [...runCandidates.values()]
      .filter(c => !selectedRunKeys.has(`${c.repo}#${c.runId}`))
      .sort((a, b) => {
        const mergeA = repoMergeMs.get(a.repo) ?? latestMergeMs
        const mergeB = repoMergeMs.get(b.repo) ?? latestMergeMs
        const startA = a.startedAt ? Date.parse(a.startedAt) : NaN
        const startB = b.startedAt ? Date.parse(b.startedAt) : NaN
        const phase = (mergeMs: number, startMs: number) => {
          if (!Number.isFinite(mergeMs) || !Number.isFinite(startMs)) return 1
          return startMs >= mergeMs ? 0 : 2
        }
        const pA = phase(mergeA, startA)
        const pB = phase(mergeB, startB)
        if (pA !== pB) return pA - pB

        if (!Number.isFinite(latestMergeMs)) {
          if (a.citedOrder !== null && b.citedOrder !== null) return a.citedOrder - b.citedOrder
          if (a.citedOrder !== null) return -1
          if (b.citedOrder !== null) return 1
        }

        const matchA = scoreWorkflowMatch(a.workflowName, a.displayTitle, cardTokens)
        const matchB = scoreWorkflowMatch(b.workflowName, b.displayTitle, cardTokens)
        if ((matchA > 0) !== (matchB > 0)) return matchA > 0 ? -1 : 1
        if (matchA !== matchB) return matchB - matchA

        if (a.citedOrder !== null && b.citedOrder !== null) return a.citedOrder - b.citedOrder
        if (a.citedOrder !== null) return -1
        if (b.citedOrder !== null) return 1

        if (Number.isFinite(startA) && Number.isFinite(startB) && startA !== startB) return startB - startA
        return 0
      })

    for (const c of fallbackRanked) {
      if (selectedRuns.length >= MAX_RUNS_PER_CARD) break
      const key = `${c.repo}#${c.runId}`
      if (!selectedRunKeys.has(key)) {
        selectedRuns.push(c)
        selectedRunKeys.add(key)
      }
    }

    interface JobLogCandidate {
      repo: string
      runId: string
      runUrl: string
      jobId: string
      jobName: string
      attempt: number
      headSha: string | null
      beforeMerge: boolean
      criterionIds: EvidenceScope
      isDirect: boolean
      wordScore: number
      isCitedRun: boolean
      runJobCount: number
      isAttempt1Failure: boolean
      orderIndex: number
    }
    const jobLogCandidates = new Map<string, JobLogCandidate>()
    let jobCandidateOrder = 0

    for (const run of selectedRuns) {
      const outcome = await readRunCached(run)
      if (!outcome.ok) {
        const error = outcome.error
        unavailableSources.push({
          source: `github-run:${run.repo}#${run.runId}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not open requested GitHub Actions run',
          blocked_action: 'read-only GitHub Actions run inspection',
        })
        continue
      }
      const readback = outcome.data
      const startTime = readback.startedAt ?? readback.createdAt ?? null
      const mergeMs = repoMergeMs.get(run.repo) ?? latestMergeMs
      const startMs = startTime ? Date.parse(startTime) : NaN
      const beforeMerge = Number.isFinite(mergeMs) && Number.isFinite(startMs) && startMs < mergeMs
      const isPrLastCommit = Boolean(
        readback.headSha && prLastCommits.get(run.repo)?.has(readback.headSha.toLowerCase()),
      )
      const attemptNum = readback.attempt ?? 1
      const attemptNote = attemptNum > 1
        ? `${attemptNum} (rerun: attempt > 1 — not a first-attempt pass)`
        : String(attemptNum)
      const resolvedRunUrl = readback.url ?? run.url

      const timingNotes = [
        beforeMerge ? 'before the merge' : null,
        isPrLastCommit ? 'last commit of the pull request' : null,
      ].filter(Boolean)

      const summaryText = [
        `Workflow: ${readback.workflowName ?? 'unknown'}`,
        `Title: ${readback.displayTitle ?? 'none'}`,
        `Result: status=${readback.status}, conclusion=${readback.conclusion ?? 'none'}`,
        `Attempt: ${attemptNote}`,
        `Event: ${readback.event ?? 'unknown'}`,
        `Branch: ${readback.headBranch ?? 'unknown'}`,
        `Commit: ${readback.headSha ?? 'unknown'}`,
        `Start time: ${startTime ?? 'unknown'}`,
        timingNotes.length > 0 ? `Timing: ${timingNotes.join(', ')}` : null,
      ].filter(Boolean).join(' | ')

      const targetedJobs = run.jobIds.length
        ? readback.jobs.filter(j => run.jobIds.includes(j.id))
        : []
      const formatJobLine = (job: RunJobInfo, prefix = '- ', showSteps = false) => {
        const runnerParts = [
          job.runnerName ? `runner=${job.runnerName}` : null,
          job.labels?.length ? `labels=[${job.labels.join(', ')}]` : null,
        ].filter(Boolean)
        const base = `${prefix}${job.name} (id=${job.id || 'unknown'}): status=${job.status}, conclusion=${job.conclusion ?? 'none'}${runnerParts.length ? `, ${runnerParts.join(', ')}` : ''}`
        if (!showSteps || !job.steps?.length) return base
        const stepSummary = job.steps
          .map(step => `${step.name}: ${step.conclusion ?? step.status}`)
          .join('; ')
        return `${base} [steps: ${stepSummary}]`
      }
      const jobsLines = readback.jobs.map(job =>
        formatJobLine(job, '- ', targetedJobs.includes(job) || job.conclusion === 'failure'),
      )
      const attempt1Lines = attemptNum > 1
        ? (readback.attempt1Jobs?.length
          ? readback.attempt1Jobs.map(job => formatJobLine(job, '- Attempt 1: ', false))
          : ['- Attempt 1 jobs: unavailable'])
        : []
      const combinedJobLines = [...jobsLines, ...attempt1Lines]
      const jobsText = combinedJobLines.length > 0
        ? `Jobs (${readback.jobs.length}${attemptNum > 1 ? `, attempt=${attemptNum} + attempt 1` : ''}):\n${combinedJobLines.join('\n')}`
        : 'Jobs: none recorded'

      const media: EvidenceItem['media'] = [
        ...chunkCaptionMedia('run_summary', resolvedRunUrl, summaryText),
        ...chunkCaptionMedia('run_jobs', resolvedRunUrl, jobsText),
      ]

      const isCitedRun = run.citedOrder !== null
      const runJobCount = Math.max(1, readback.jobs.length)
      const registerJobCandidate = (job: RunJobInfo, jobAttempt: number, fromCitedAttempt = true) => {
        if (!job.id) return
        const jKey = `${run.repo}#${job.id}`
        const isDirect = run.jobIds.includes(job.id)
        const wordScore = scoreWorkflowMatch(job.name, null, cardTokens)
        const isFail = job.conclusion === 'failure' || job.conclusion === 'timed_out' || job.conclusion === 'action_required'
        const isAttempt1Failure = jobAttempt === 1 && isFail
        const existing = jobLogCandidates.get(jKey)
        if (existing) {
          existing.isDirect = existing.isDirect || isDirect
          existing.isCitedRun = existing.isCitedRun || (isCitedRun && fromCitedAttempt)
          existing.isAttempt1Failure = existing.isAttempt1Failure || isAttempt1Failure
          return
        }
        jobLogCandidates.set(jKey, {
          repo: run.repo,
          runId: readback.runId || run.runId,
          runUrl: resolvedRunUrl,
          jobId: job.id,
          jobName: job.name,
          attempt: jobAttempt,
          headSha: readback.headSha,
          beforeMerge,
          criterionIds: run.criterionIds,
          isDirect,
          wordScore,
          isCitedRun: isCitedRun && fromCitedAttempt,
          runJobCount,
          isAttempt1Failure,
          orderIndex: jobCandidateOrder++,
        })
      }

      for (const job of readback.jobs) {
        registerJobCandidate(job, attemptNum, true)
      }
      if (attemptNum > 1 && readback.attempt1Jobs) {
        for (const a1Job of readback.attempt1Jobs) {
          registerJobCandidate(a1Job, 1, false)
        }
      }
      for (const directJobId of run.jobIds) {
        const jKey = `${run.repo}#${directJobId}`
        if (!jobLogCandidates.has(jKey)) {
          jobLogCandidates.set(jKey, {
            repo: run.repo,
            runId: readback.runId || run.runId,
            runUrl: resolvedRunUrl,
            jobId: directJobId,
            jobName: directJobId,
            attempt: attemptNum,
            headSha: readback.headSha,
            beforeMerge,
            criterionIds: run.criterionIds,
            isDirect: true,
            wordScore: 0,
            isCitedRun,
            runJobCount,
            isAttempt1Failure: false,
            orderIndex: jobCandidateOrder++,
          })
        }
      }

      newEvidence.push(evidenceItemSchema.parse({
        evidence_id: `opened-run-${run.repo}-${run.runId}`,
        ...evidenceScope(run.criterionIds),
        source: {
          kind: 'ci_run_readback',
          id: `${run.repo}#run-${run.runId}`,
          url: resolvedRunUrl,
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
        run_attempt: attemptNum,
        run_commit: readback.headSha,
        run_branch: readback.headBranch,
        run_trigger: readback.event,
        run_started_at: startTime,
        before_merge: beforeMerge,
        ...(isPrLastCommit ? { is_pr_last_commit: true } : {}),
        run_jobs: readback.jobs.map(j => ({
          id: j.id,
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          ...(j.runnerName ? { runner_name: j.runnerName } : {}),
          ...(j.labels?.length ? { labels: j.labels } : {}),
        })),
        ...(attemptNum > 1 && readback.attempt1Jobs
          ? {
            attempt_1_jobs: readback.attempt1Jobs.map(j => ({
              id: j.id,
              name: j.name,
              status: j.status,
              conclusion: j.conclusion,
              ...(j.runnerName ? { runner_name: j.runnerName } : {}),
              ...(j.labels?.length ? { labels: j.labels } : {}),
            })),
          }
          : {}),
      }))
    }

    // 2b. Read up to MAX_JOB_LOGS_PER_CARD job logs:
    // named job > word match > jobs of cited runs (including successful, fewest jobs first) > failed first attempts
    if (jobLogReader && jobLogCandidates.size > 0) {
      const rankedJobLogs = [...jobLogCandidates.values()]
        .filter(j => j.isDirect || j.wordScore > 0 || j.isCitedRun || j.isAttempt1Failure)
        .sort((a, b) => {
          const tier = (c: JobLogCandidate) => (c.isDirect ? 0 : c.wordScore > 0 ? 1 : c.isCitedRun ? 2 : 3)
          const tA = tier(a)
          const tB = tier(b)
          if (tA !== tB) return tA - tB
          if (tA === 1 && a.wordScore !== b.wordScore) return b.wordScore - a.wordScore
          if (tA === 2 && a.runJobCount !== b.runJobCount) return a.runJobCount - b.runJobCount
          if (a.beforeMerge !== b.beforeMerge) return a.beforeMerge ? 1 : -1
          return a.orderIndex - b.orderIndex
        })
        .slice(0, MAX_JOB_LOGS_PER_CARD)

      for (const job of rankedJobLogs) {
        try {
          const rawLog = await jobLogReader(job.repo, job.runId, job.jobId)
          const excerpt = selectJobLogExcerpt(rawLog, {
            jobId: job.jobId,
            jobName: job.jobName,
            runId: job.runId,
            attempt: job.attempt,
            commit: job.headSha,
            cardTokens,
          })
          const jobUrl = `${job.runUrl}/job/${job.jobId}`
          newEvidence.push(evidenceItemSchema.parse({
            evidence_id: `opened-job-log-${job.repo}-${job.jobId}`,
            ...evidenceScope(job.criterionIds),
            source: {
              kind: 'job_log_readback',
              id: `${job.repo}#job-${job.jobId}`,
              url: jobUrl,
            },
            captured_at: new Date().toISOString(),
            environment: 'github-read-only',
            role: 'inspector-gh',
            build_revision: packet.build.revision,
            reported_by: 'inspector:gh',
            access: { status: 'available', reason: null },
            media: chunkCaptionMedia('job_log', jobUrl, excerpt),
            opened_scope: 'job_log_readback',
            run_id: job.runId,
            job_id: job.jobId,
            job_name: job.jobName,
            run_attempt: job.attempt,
            run_commit: job.headSha,
            before_merge: job.beforeMerge,
          }))
        } catch (error) {
          unavailableSources.push({
            source: `github-job-log:${job.repo}#${job.jobId}`,
            reason: clip(error instanceof Error ? error.message : String(error), 1000) || 'Could not read GitHub Actions job log',
            blocked_action: 'read-only GitHub Actions job log inspection',
          })
        }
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
          ...evidenceScope(cardScopes.get(linkedKey) ?? 'card'),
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

    // 4. Open named still pictures first, then recordings, then remaining stills.
    // Recordings share the 24-picture / 40 MB card budget. Named stills keep their place.
    const shouldFetchPictures = Boolean(sortedAttachments && cardId)
      && (!openEvidenceRequest || wantsPicture || wantsRecording || linkedEvidence)
    if (shouldFetchPictures && sortedAttachments && attachmentReader && cardId) {
      const videoAttachments = sortedAttachments.filter(isCandidateVideoAttachment)
      videoRecordingCount = videoAttachments.length

      const rawPictureCandidates = sortedAttachments.filter(
        att => !isCandidateVideoAttachment(att) && isCandidatePictureAttachment(att),
      )
      const newestSubmissionComment = [...comments]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .find(c => /^Submit for Review\s+via Tin Star\b/i.test((c.body ?? '').trim()))
      const namedPictureCorpus = [
        newestSubmissionComment?.body ?? '',
        request ?? '',
        ...packet.plan.map(p => `${p.outcome.expect} ${p.proof_required} ${p.setup.data} ${p.setup.steps.join(' ')}`),
      ].join('\n').toLowerCase()

      const namedPictures = rawPictureCandidates.filter(att => isNamedPicture(att, namedPictureCorpus))
      const unnamedPictures = rawPictureCandidates.filter(att => !isNamedPicture(att, namedPictureCorpus))
      const pictureCandidates = [...namedPictures, ...unnamedPictures]
      const recordingCandidates = [
        ...videoAttachments.filter(att => isNamedPicture(att, namedPictureCorpus)),
        ...videoAttachments.filter(att => !isNamedPicture(att, namedPictureCorpus)),
      ]

      let totalOpenedPictureBytes = 0
      let skippedLimitCount = 0
      let hitCountCap = false
      let hitTotalByteCap = false
      const openedRecordingPictures: Array<{ filename: string; timeS: number }> = []
      const recordingSpeechNotes: Array<{ filename: string; lines: SpeechLine[]; notice: string | null }> = []
      const recordingPauseNotes: Array<{ filename: string; line: string }> = []
      const unopenedRecordings: Array<{ filename: string; reason: string }> = []
      if (!tempDir) {
        unavailableSources.push({
          source: `attachments:${packet.card_key}:media`,
          reason: 'Picture and recording files need a caller-owned directory',
          blocked_action: 'read-only picture attachment inspection',
        })
      } else {
      const mediaDir = tempDir
      mkdirSync(tempDir, { recursive: true })

      const markRecordingUnopened = (att: AttachmentMeta, reason: string) => {
        unopenedRecordings.push({ filename: att.filename, reason })
        unavailableSources.push({
          source: `attachment:${att.id}:${att.filename}`,
          reason: `Recording ${att.filename} was not opened: ${reason}`,
          blocked_action: 'read-only recording inspection',
        })
      }

      const openStillPicture = async (att: AttachmentMeta): Promise<void> => {
        if (openedImages.length >= MAX_PICTURES_PER_CARD) {
          skippedLimitCount++
          hitCountCap = true
          return
        }
        if (typeof att.size === 'number' && att.size > MAX_PICTURE_BYTES) {
          unavailableSources.push({
            source: `attachment:${att.id}:${att.filename}`,
            reason: `Picture exceeds 5 MB limit (${att.size} bytes > ${MAX_PICTURE_BYTES} bytes)`,
            blocked_action: 'read-only picture attachment inspection',
          })
          return
        }
        if (typeof att.size === 'number' && totalOpenedPictureBytes + att.size > MAX_TOTAL_PICTURE_BYTES) {
          skippedLimitCount++
          hitTotalByteCap = true
          return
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
            return
          }
          if (totalOpenedPictureBytes + bytes.byteLength > MAX_TOTAL_PICTURE_BYTES) {
            skippedLimitCount++
            hitTotalByteCap = true
            return
          }
          const format = detectImageFormat(bytes)
          if (!format) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: 'Attachment content is not a valid PNG, JPEG, or WebP picture',
              blocked_action: 'read-only picture attachment inspection',
            })
            return
          }
          totalOpenedPictureBytes += bytes.byteLength
          const pictureNumber = openedImages.length + 1
          const fileName = `pic-${String(pictureNumber).padStart(2, '0')}.${format.ext}`
          const savedPath = join(mediaDir, fileName)
          writeFileSync(savedPath, bytes, { mode: 0o600 })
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
            ...evidenceScope(attachmentScope(att)),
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

      for (const att of namedPictures) {
        await openStillPicture(att)
      }

      let openedRecordingCount = 0
      let totalRecordingBytes = 0
      const recordingPictureBudget = Math.max(0, MAX_PICTURES_PER_CARD - openedImages.length)
      const shareableRecordingCount = Math.min(
        MAX_RECORDINGS_PER_CARD,
        recordingCandidates.filter(att => !(typeof att.size === 'number' && att.size > MAX_RECORDING_BYTES)).length,
      )
      const minRecordingPictureShare = shareableRecordingCount > 0
        ? Math.floor(recordingPictureBudget / shareableRecordingCount)
        : 0
      let shareableRecordingsSeen = 0
      for (const att of recordingCandidates) {
        if (openedRecordingCount >= MAX_RECORDINGS_PER_CARD) {
          markRecordingUnopened(att, `exceeded ${MAX_RECORDINGS_PER_CARD} recordings per card`)
          continue
        }
        if (typeof att.size === 'number' && att.size > MAX_RECORDING_BYTES) {
          markRecordingUnopened(att, `exceeds 10 MB limit (${att.size} bytes > ${MAX_RECORDING_BYTES} bytes)`)
          continue
        }
        if (typeof att.size === 'number' && totalRecordingBytes + att.size > MAX_TOTAL_RECORDING_BYTES) {
          markRecordingUnopened(att, `exceeds 60 MB recording download limit for this card`)
          continue
        }
        const remainingPictureSlots = MAX_PICTURES_PER_CARD - openedImages.length
        const laterShareable = Math.max(0, shareableRecordingCount - shareableRecordingsSeen - 1)
        const reservedForLater = laterShareable * minRecordingPictureShare
        const recordingPictureSlots = Math.max(0, remainingPictureSlots - reservedForLater)
        shareableRecordingsSeen++
        try {
          const ext = extname(att.filename).toLowerCase() || '.mp4'
          const recordingPath = join(mediaDir, `rec-${att.id}${ext}`)
          let downloadedBytes = 0
          if (attachmentReader.downloadToFile) {
            downloadedBytes = await attachmentReader.downloadToFile(cardId, att.id, MAX_RECORDING_BYTES, recordingPath)
          } else {
            const bytes = await attachmentReader.download(cardId, att.id, MAX_RECORDING_BYTES)
            downloadedBytes = bytes.byteLength
            writeFileSync(recordingPath, bytes, { mode: 0o600 })
          }
          if (downloadedBytes === 0 || downloadedBytes > MAX_RECORDING_BYTES) {
            markRecordingUnopened(
              att,
              downloadedBytes === 0
                ? 'recording attachment is empty'
                : `exceeds 10 MB limit (${downloadedBytes} bytes > ${MAX_RECORDING_BYTES} bytes)`,
            )
            continue
          }
          if (totalRecordingBytes + downloadedBytes > MAX_TOTAL_RECORDING_BYTES) {
            markRecordingUnopened(att, 'exceeds 60 MB recording download limit for this card')
            continue
          }
          openedRecordingCount++
          totalRecordingBytes += downloadedBytes
          if (!recordingFileLooksPlayable(recordingPath)) {
            markRecordingUnopened(att, 'recording is not a readable mp4, webm, or mov file')
            continue
          }
          const stillDir = join(mediaDir, `rec-${att.id}-stills`)
          let stills: Awaited<ReturnType<typeof extractRecordingStills>> = []
          let stillFailure: string | null = null
          if (recordingPictureSlots > 0) {
            try {
              stills = await extractRecordingStills({
                recordingPath,
                outputDir: stillDir,
                maxPictures: Math.min(MAX_RECORDING_STILLS_PER_FILE, recordingPictureSlots),
                ...recordingRead,
              })
            } catch (error) {
              if (error instanceof ClipJobBusyError || error instanceof ClipResourceLimitError) {
                throw error
              }
              stillFailure = recordingOpenFailureReason(error)
              stills = []
            }
          }
          const baseAttachmentUrl = serverUrl
            ? `${serverUrl.replace(/\/+$/, '')}/api/reconciliation/attachments?card_id=${encodeURIComponent(cardId)}&attachment_id=${encodeURIComponent(att.id)}`
            : null
          let keptFromRecording = 0
          for (const still of stills) {
            if (openedImages.length >= MAX_PICTURES_PER_CARD) {
              hitCountCap = true
              break
            }
            if (keptFromRecording >= recordingPictureSlots) break
            if (still.bytes > MAX_PICTURE_BYTES) continue
            if (totalOpenedPictureBytes + still.bytes > MAX_TOTAL_PICTURE_BYTES) {
              hitTotalByteCap = true
              break
            }
            totalOpenedPictureBytes += still.bytes
            const pictureNumber = openedImages.length + 1
            const evidenceId = recordingStillEvidenceId(att.id, still.timeS)
            const label = recordingPictureLabel(att.filename, still.timeS)
            openedImages.push({
              attachmentId: att.id,
              number: pictureNumber,
              filename: label,
              createdAt: att.created_at ?? null,
              mimeType: still.mimeType,
              bytes: still.bytes,
              path: still.path,
              evidenceId,
            })
            openedRecordingPictures.push({ filename: att.filename, timeS: still.timeS })
            keptFromRecording++
            newEvidence.push(evidenceItemSchema.parse({
              evidence_id: evidenceId,
              ...evidenceScope(attachmentScope(att)),
              source: {
                kind: 'recording_still_readback',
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
                  kind: 'recording_still',
                  url: baseAttachmentUrl,
                  caption: clip(
                    `Picture #${pictureNumber}: ${label} (date: ${att.created_at ?? 'unknown'}, type: ${still.mimeType}, size: ${still.bytes} bytes)`,
                    MAX_CAPTION_CHARS,
                  ),
                },
              ],
              opened_scope: 'recording_still_readback',
              attachment_id: att.id,
              attachment_filename: att.filename,
              attachment_created_at: att.created_at ?? null,
              picture_number: pictureNumber,
              recording_time_s: still.timeS,
              recording_time_label: label,
            }))
          }
          const speech = await transcribeRecordingSpeech({
            recordingPath,
            ...recordingRead,
          })
          recordingSpeechNotes.push({ filename: att.filename, lines: speech.lines, notice: speech.notice })
          const pauses = await measureRecordingPauses({
            recordingPath,
            ...recordingRead,
          })
          recordingPauseNotes.push({ filename: att.filename, line: pauses.line })
          if (!pauses.line.startsWith('Measured pauses in the sound: not measured')) {
            const pauseEvidenceId = recordingPauseEvidenceId(att.id)
            newEvidence.push(evidenceItemSchema.parse({
              evidence_id: pauseEvidenceId,
              ...evidenceScope(attachmentScope(att, pauses.line)),
              source: {
                kind: 'recording_pause_readback',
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
                  kind: 'recording_pause',
                  url: baseAttachmentUrl,
                  caption: clip(
                    `recording ${att.filename}: ${pauses.line}`,
                    MAX_CAPTION_CHARS,
                  ),
                },
              ],
              opened_scope: 'recording_pause_readback',
              attachment_id: att.id,
              attachment_filename: att.filename,
              recording_pauses: pauses.pauses,
            }))
          }
          if (keptFromRecording === 0 && stills.length === 0 && recordingPictureSlots > 0) {
            unavailableSources.push({
              source: `attachment:${att.id}:${att.filename}`,
              reason: stillFailure
                ? `Recording ${att.filename} pictures were not opened: ${stillFailure}`
                : `Recording ${att.filename} pictures were not opened`,
              blocked_action: 'read-only recording inspection',
            })
          }
          for (const [index, line] of speech.lines.entries()) {
            const evidenceId = recordingSpeechEvidenceId(att.id, line.start, index)
            newEvidence.push(evidenceItemSchema.parse({
              evidence_id: evidenceId,
              ...evidenceScope(attachmentScope(att, line.text)),
              source: {
                kind: 'recording_speech_readback',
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
                  kind: 'recording_speech',
                  url: baseAttachmentUrl,
                  caption: clip(
                    `recording ${att.filename}, at ${formatRecordingTime(line.start)}: ${line.text} (written down by a program, small mistakes possible)`,
                    MAX_CAPTION_CHARS,
                  ),
                },
              ],
              opened_scope: 'recording_speech_readback',
              attachment_id: att.id,
              attachment_filename: att.filename,
              recording_time_s: line.start,
            }))
          }
        } catch (error) {
          markRecordingUnopened(att, recordingOpenFailureReason(error))
        }
      }

      for (const att of unnamedPictures) {
        await openStillPicture(att)
      }

      const openedStillIds = new Set(
        newEvidence.filter(item => item.opened_scope === 'image_attachment_readback').map(item => item.evidence_id),
      )
      if (pictureCandidates.length > 0 && (skippedLimitCount > 0 || openedImages.filter(img => openedStillIds.has(img.evidenceId)).length < pictureCandidates.length)) {
        const openedStillCount = openedImages.filter(img => openedStillIds.has(img.evidenceId)).length
        const capReasons = [
          hitCountCap ? `max ${MAX_PICTURES_PER_CARD} pictures` : null,
          hitTotalByteCap ? `max ${MAX_TOTAL_PICTURE_BYTES / (1024 * 1024)} MB total` : null,
        ].filter(Boolean).join(', ')
        pictureSelectionSummary = `Opened ${openedStillCount} of ${pictureCandidates.length} pictures${capReasons ? ` (${capReasons})` : ''}`
        if (skippedLimitCount > 0) {
          unavailableSources.push({
            source: `attachments:${packet.card_key}:pictures`,
            reason: pictureSelectionSummary,
            blocked_action: 'read-only picture attachment inspection',
          })
        }
      }

      if (videoRecordingCount > 0) {
        recordingNotes = buildRecordingJudgeNotes({
          pictures: openedRecordingPictures,
          speech: recordingSpeechNotes,
          pauses: recordingPauseNotes,
          unopened: unopenedRecordings,
        })
      }
      }
    }

    const unopenedLinkedCards = allNamedKeys.filter(key => key !== packet.card_key && !openedCardKeys.has(key))

    if (openEvidenceRequest) {
      const openedStillPictures = newEvidence.filter(item =>
        item.opened_scope === 'image_attachment_readback' && item.access.status === 'available')
      const openedRecordingEvidence = newEvidence.filter(item =>
        (item.opened_scope === 'recording_still_readback'
          || item.opened_scope === 'recording_speech_readback'
          || item.opened_scope === 'recording_pause_readback')
        && item.access.status === 'available')
      const pictureRequirementMet = !wantsPicture
        || (openedStillPictures.length > 0 && !unavailableSources.some(s =>
          s.blocked_action === 'read-only picture attachment inspection'))
      const recordingRequirementMet = !wantsRecording
        || (requestedRecordingNames.length > 0
          ? requestedRecordingNames.every(name => {
            const ids = (sortedAttachments ?? [])
              .filter(att => isCandidateVideoAttachment(att) && att.filename === name)
              .map(att => att.id)
            return ids.length > 0 && ids.every(id => openedRecordingEvidence.some(item => item.attachment_id === id))
          })
          : openedRecordingEvidence.length > 0)
      const textFileRequirementMet = !wantsTextFile
        || (openedTextFiles.length > 0 && !unavailableSources.some(s => s.blocked_action === 'read-only text attachment inspection'))
      const openedIds = new Set(newEvidence.filter(item => item.opened_scope !== 'pr_metadata_only').map(item => item.evidence_id))
      const answered = !noTarget && !missingTarget && pictureRequirementMet && recordingRequirementMet && textFileRequirementMet
        && openedIds.size > 0
        && prs.every(pr => openedIds.has(`opened-pr-${pr.repo}-${pr.number}`))
        && runs.every(run => openedIds.has(`opened-run-${run.repo}-${run.runId}`))
        && keys.every(key => openedCardKeys.has(key))
        && [...citedCommentIds].every(id => newEvidence.some(item =>
          Array.isArray(item.opened_comment_ids) && item.opened_comment_ids.includes(id)))
      return {
        newEvidence,
        unavailableSources,
        openedImages,
        openedTextFiles,
        videoRecordingCount,
        pictureSelectionSummary,
        recordingNotes,
        unopenedLinkedCards,
        resolvedEvidenceRequest: {
          request_id: openEvidenceRequest.request_id,
          state: answered ? 'answered' : 'blocked',
          evidence_ids: noTarget ? [] : newEvidence.map(item => item.evidence_id),
          blocker: answered ? null : noTarget
            ? 'No openable PR, run, card, picture, text file, or comment identified for this request'
            : unavailableSources[0]?.reason ?? 'Could not open all requested proof',
        },
      }
    }
    if (newEvidence.length === 0 && unavailableSources.length === 0 && unopenedLinkedCards.length === 0) return null
    return {
      newEvidence,
      unavailableSources,
      openedImages,
      openedTextFiles,
      videoRecordingCount,
      pictureSelectionSummary,
      recordingNotes,
      unopenedLinkedCards,
    }
  }
}
