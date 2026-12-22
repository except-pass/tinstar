import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { evidenceItemSchema, type EvidenceItem, type ReviewPacket } from '../../../shared/reviewPacket'
import { cardProjects, extractRelatedKeys, normalizeCommentsChronological, reconstructReviewEpisodes } from './history'
import type { IndependentCheckHandler } from './runner'
import type { RawWorkCardRecord, RawWorkComment, UnavailableSourceNotice } from './types'

const execFileAsync = promisify(execFile)

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#][^\s)]*)?/g
const COMMENT_ID_RE = /\b(?:focusedCommentId|comment(?:Id)?)[\s:#=-]+([1-9]\d*)\b/gi

const MAX_PRS_PER_CARD = 3
const MAX_LINKED_CARDS = 3
const MAX_COMMENTS_PER_LINKED_CARD = 6
const MAX_BODY_CHARS = 3_000
const MAX_CHECKS_CHARS = 2_500
const MAX_CAPTION_CHARS = 4_000
const MAX_COMMENT_CHARS = 1_500
const CARD_UNAVAILABLE = 'Linked card unavailable via read-only get_work'

function clip(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return clean.slice(0, maxChars - 1) + '…'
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

export type PullReader = (repo: string, prNumber: string) => Promise<PullReadbackResult>
export type JiraCardReader = (cardKey: string) => Promise<RawWorkCardRecord | null>

export const defaultPullReader: PullReader = async (repo, prNumber) => {
  const [viewRes, checksRes, diffRes] = await Promise.allSettled([
    execFileAsync('gh-axi', ['pr', 'view', prNumber, '--repo', repo, '--full'], { timeout: 20_000 }),
    execFileAsync('gh-axi', ['pr', 'checks', prNumber, '--repo', repo], { timeout: 20_000 }),
    execFileAsync('gh-axi', ['pr', 'diff', prNumber, '--repo', repo], { timeout: 20_000 }),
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

function collectOrderedPullUrls(packet: ReviewPacket, recentComments: RawWorkComment[], request?: string): Array<{ repo: string; number: string; url: string; criterionIds: string[] }> {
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

  // Prefer evidence URLs first, then recent comments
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
  return found
}

function collectLinkedCardKeys(
  packet: ReviewPacket,
  recentComments: RawWorkComment[],
  allowedProjects: ReadonlySet<string>,
  request?: string,
): { keys: string[]; citedCommentIds: Set<string> } {
  const keys: string[] = []
  const seen = new Set<string>(request ? [] : [packet.card_key])
  const citedCommentIds = new Set<string>()

  const scan = (text: string) => {
    for (const key of extractRelatedKeys('', [text], allowedProjects)) {
      if (!seen.has(key)) {
        seen.add(key)
        if (request || keys.length < MAX_LINKED_CARDS) keys.push(key)
      }
    }
    for (const match of text.matchAll(request ? COMMENT_ID_RE : /\b([1-9]\d{4,7})\b/g)) {
      citedCommentIds.add(match[1]!)
    }
  }

  if (request) {
    scan(request.replace(PR_URL_RE, ''))
    if (!keys.length && citedCommentIds.size) keys.push(packet.card_key)
    return { keys, citedCommentIds }
  }
  for (const item of packet.evidence) {
    if (item.source.url) scan(item.source.url)
    for (const media of item.media) {
      if (media.caption) scan(media.caption)
      if (media.url) scan(media.url)
    }
  }
  for (const rel of packet.related_cards) {
    scan(rel.key)
  }
  for (const criterion of packet.plan) {
    scan(`${criterion.outcome.expect} ${criterion.proof_required}`)
  }
  for (const comment of recentComments) {
    if (comment.body) scan(comment.body)
  }
  return { keys, citedCommentIds }
}

export interface EvidenceOpenerDeps {
  allowedProjects?: ReadonlySet<string>
  recentComments?: RawWorkComment[]
  pullReader?: PullReader
  jiraReader?: JiraCardReader
}

/**
 * Create a bounded read-only evidence opener that reads:
 * 1. Pull requests (description, changed files, named checks, and bounded diff)
 * 2. Linked Jira cards and exact cited comments (via read-only get_work)
 * Every opened item records exact provenance (`opened_scope`) so metadata-only
 * reads never masquerade as behavioral proof.
 */
export function createReadOnlyEvidenceOpener(deps: EvidenceOpenerDeps = {}): IndependentCheckHandler {
  const pullReader = deps.pullReader ?? defaultPullReader
  const jiraReader = deps.jiraReader

  return async ({ packet, openEvidenceRequest, missingCriterionIds, recentComments = deps.recentComments }) => {
    const comments = recentComments ?? []
    const request = openEvidenceRequest?.text
    const prs = collectOrderedPullUrls(packet, comments, request)
    const projects = new Set([...cardProjects([packet.card_key]), ...(deps.allowedProjects ?? [])])
    const { keys, citedCommentIds } = collectLinkedCardKeys(packet, comments, projects, request)
    const requestText = request?.replace(PR_URL_RE, '') ?? ''
    const wantsPull = /\b(?:PRs?|pull requests?|diffs?)\b/i.test(requestText)
    const wantsCard = /\b(?:cards?|tickets?|issues?)\b/i.test(requestText)
    const linkedEvidence = /\blinked evidence\b/i.test(requestText)
    if (!prs.length && (wantsPull || linkedEvidence)) {
      prs.push(...collectOrderedPullUrls(packet, comments))
    }
    if (!keys.length && (wantsCard || linkedEvidence)) {
      keys.push(...collectLinkedCardKeys(packet, comments, projects).keys)
    }
    const missingTarget = (wantsPull && !prs.length) || (wantsCard && !keys.length)
    const noTarget = openEvidenceRequest && !prs.length && !keys.length
    if (noTarget && missingCriterionIds.length) {
      prs.push(...collectOrderedPullUrls(packet, comments))
      keys.push(...collectLinkedCardKeys(packet, comments, projects).keys)
    }
    const newEvidence: EvidenceItem[] = []
    const unavailableSources: UnavailableSourceNotice[] = []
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

    // 2. Open up to MAX_LINKED_CARDS Jira cards and cited comments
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
      } catch (error) {
        unavailableSources.push({
          source: `card:${linkedKey}`,
          reason: clip(error instanceof Error ? error.message : String(error), 1000) || CARD_UNAVAILABLE,
          blocked_action: 'read-only linked card inspection',
        })
      }
    }

    if (openEvidenceRequest) {
      const answered = !noTarget && !missingTarget && newEvidence.length > 0 && newEvidence.length === prs.length + keys.length
        && newEvidence.every(item => item.opened_scope !== 'pr_metadata_only')
        && [...citedCommentIds].every(id => newEvidence.some(item =>
          Array.isArray(item.opened_comment_ids) && item.opened_comment_ids.includes(id)))
      return {
        newEvidence,
        unavailableSources,
        resolvedEvidenceRequest: {
          request_id: openEvidenceRequest.request_id,
          state: answered ? 'answered' : 'blocked',
          evidence_ids: noTarget ? [] : newEvidence.map(item => item.evidence_id),
          blocker: answered ? null : noTarget
            ? 'No openable PR, card or comment identified for this request'
            : unavailableSources[0]?.reason ?? 'Could not open all requested PR proof or linked card comments',
        },
      }
    }
    if (newEvidence.length === 0 && unavailableSources.length === 0) return null
    return { newEvidence, unavailableSources }
  }
}
