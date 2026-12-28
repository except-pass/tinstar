import type {
  AttachmentReadState,
  AssembleReviewPacketInput,
  InspectorAttachment,
  InspectorCardLink,
  InspectorComment,
  InspectorContractInput,
  InspectorStatusChange,
} from './assemblePacket'
import { assembleReviewPacket, buildQueueReport } from './assemblePacket'
import { designHistorySchema, type QueueReport, type ReviewPacket } from '../../shared/reviewPacket'
import { verificationPlanSchema } from '../../shared/workflow'
import { jiraWorkReadback } from '../reconciliation/workReadback'
import { JiraAttachmentTooLargeError, type JiraAttachmentSummary, type JiraWork } from '../reconciliation/jiraWork'

const TEXT_ATTACHMENT_BYTES_LIMIT = 64 * 1024
const PR_URL_PATTERN = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/gi

export interface InspectorContractReader {
  readImplementationContract(
    cardId: string,
    options: { revision?: string; offset: number; limit: number },
  ): Promise<unknown>
}

export interface InspectorCardTarget {
  id: string
  key: string
  title: string
}

export interface InspectorQueueReadOptions {
  snapshot_id: string
  concurrency?: number
  read_attachment_previews?: boolean
  now?: () => string
}

function isTextAttachment(mimeType: string, filename: string): boolean {
  const lowerMime = mimeType.toLowerCase()
  if (lowerMime.startsWith('text/') || lowerMime === 'application/json') return true
  return /\.(?:txt|md|log|json|csv|ya?ml)$/i.test(filename)
}

function extractPrUrlsFromPacket(packet: ReviewPacket): string[] {
  const urls = new Set<string>()
  if (packet.build.url) {
    for (const match of packet.build.url.match(PR_URL_PATTERN) ?? []) urls.add(match)
  }
  for (const item of packet.evidence) {
    for (const media of item.media) {
      if (media.url) {
        for (const match of media.url.match(PR_URL_PATTERN) ?? []) urls.add(match)
      }
    }
  }
  return [...urls]
}

/** Link cards that share a PR URL without merging or collapsing their separate criteria or findings. */
export function attachSharedFixLinks(packets: ReviewPacket[]): ReviewPacket[] {
  const byPr = new Map<string, string[]>()
  for (const packet of packets) {
    for (const pr of extractPrUrlsFromPacket(packet)) {
      const list = byPr.get(pr) ?? []
      if (!list.includes(packet.card_key)) list.push(packet.card_key)
      byPr.set(pr, list)
    }
  }
  return packets.map(packet => {
    const extraKeys = new Set<string>()
    for (const pr of extractPrUrlsFromPacket(packet)) {
      for (const peerKey of byPr.get(pr) ?? []) {
        if (peerKey !== packet.card_key) extraKeys.add(peerKey)
      }
    }
    if (extraKeys.size === 0) return packet
    const existing = new Set(packet.related_cards.map(r => r.key))
    const additions = [...extraKeys]
      .filter(key => !existing.has(key))
      .map(key => ({ key, reason: 'same fix' }))
    return additions.length
      ? { ...packet, related_cards: [...packet.related_cards, ...additions] }
      : packet
  })
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const concurrency = Math.max(1, Math.floor(limit))
  const results: R[] = new Array(items.length)
  let nextIndex = 0
  const worker = async () => {
    for (;;) {
      const index = nextIndex++
      if (index >= items.length) return
      results[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return results
}

export function parseContractReadback(raw: unknown): InspectorContractInput | null {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid contract response')
  const obj = raw as Record<string, unknown>
  if (obj.outcome === 'unavailable' && obj.reason === 'No completed contract with that version'
    && Array.isArray(obj.versions) && obj.versions.length === 0) return null
  if (obj.outcome !== 'available' || !obj.manifest) {
    throw new Error(`Contract read failed (${obj.code ?? obj.outcome}): ${obj.message ?? obj.reason ?? 'Missing manifest'}`)
  }
  const manifest = obj.manifest as Record<string, unknown>
  const changed = obj.criterion_changed_at as InspectorContractInput['criterion_changed_at']
  return {
    version: typeof manifest.version === 'string' ? manifest.version : null,
    revision_id: typeof manifest.revision_id === 'string' ? manifest.revision_id : null,
    hash: typeof manifest.hash === 'string' ? manifest.hash : null,
    design_context: obj.design_context == null ? undefined : designHistorySchema.parse(obj.design_context),
    verification_plan: obj.verification_plan == null ? null : verificationPlanSchema.parse(obj.verification_plan),
    criterion_changed_at: changed,
  }
}

/** Thin read-only Jira reader that hydrates `assembleReviewPacket` from live JiraWork data. */
export class InspectorReader {
  constructor(
    private readonly jira: JiraWork,
    private readonly contracts?: InspectorContractReader,
  ) {}

  async readCard(
    cardId: string,
    options: {
      trustIndependentComments?: boolean
      readAttachmentPreviews?: boolean
      onCard?: (card: AssembleReviewPacketInput['card']) => void
      now?: () => string
    } = {},
  ): Promise<ReviewPacket> {
    const issueResult = await this.jira.get(cardId, false, '## ')
    if (issueResult.outcome !== 'available' || !issueResult.card) {
      throw new Error(issueResult.message ?? `Card ${cardId} unavailable`)
    }
    const card = issueResult.card
    const notesResult = await this.jira.allNotes(cardId)
    const contract = this.contracts
      ? parseContractReadback(await this.contracts.readImplementationContract(cardId, { offset: 0, limit: 200 }))
      : null
    const historyResult = await this.jira.statusHistory(cardId)
    const attachmentsState = await this.readAttachments(cardId, options)

    const comments: InspectorComment[] = notesResult.comments.map(comment => ({
      id: String(comment.id),
      body: comment.body ?? '',
      created_at: comment.created_at,
      author_id: comment.author_id ?? null,
    }))

    const statusHistory: InspectorStatusChange[] = historyResult.changes
      .filter(change => change.field === 'status')
      .map(change => ({
        from: change.from,
        to: change.to,
        occurred_at: change.occurredAt !== null
          ? new Date(change.occurredAt).toISOString()
          : card.updated_at,
        entry_id: change.entryId,
      }))

    const input: AssembleReviewPacketInput = {
      card: {
        id: card.id,
        key: card.key,
        title: card.name,
        status: card.status,
        url: card.url,
        updated_at: card.updated_at,
        owner: card.owner,
        owner_reservations: card.owner_reservations,
        assignee: card.assignee,
        description: card.description,
        initiative: card.initiative,
        epic: card.epic,
        links: card.links as InspectorCardLink[],
      },
      contract,
      comments: {
        items: comments,
        complete: notesResult.complete,
        truncated_reason: notesResult.reason ?? null,
      },
      attachments: attachmentsState,
      status_history: statusHistory,
      description_history: historyResult.descriptions,
      assembled_at: options.now?.(),
    }
    const normalized = jiraWorkReadback(input)
    options.onCard?.(normalized.card)
    return assembleReviewPacket(normalized, options)
  }

  private async readAttachments(
    cardId: string,
    options: { readAttachmentPreviews?: boolean },
  ): Promise<AttachmentReadState> {
    let list: JiraAttachmentSummary[]
    try {
      list = await this.jira.listAttachments(cardId)
    } catch (error) {
      return {
        status: 'unavailable',
        reason: error instanceof Error ? error.message : 'Attachment inventory unavailable',
      }
    }
    const items: InspectorAttachment[] = []
    for (const entry of list) {
      if (/^tinstar-contract-[a-f0-9-]+\.json$/i.test(entry.filename)) continue
      if (!options.readAttachmentPreviews || entry.size > TEXT_ATTACHMENT_BYTES_LIMIT || !isTextAttachment(entry.mime_type, entry.filename)) {
        items.push({
          ...entry,
          access: 'available',
        })
        continue
      }
      try {
        const { content } = await this.jira.readAttachmentContent(cardId, entry.id, TEXT_ATTACHMENT_BYTES_LIMIT)
        items.push({
          ...entry,
          access: 'available',
          content_text: content.toString('utf8'),
        })
      } catch (error) {
        items.push(error instanceof JiraAttachmentTooLargeError ? { ...entry, access: 'available' } : {
          ...entry,
          access: 'inaccessible',
          access_reason: error instanceof Error ? error.message : 'Attachment content unreadable',
        })
      }
    }
    return { status: 'available', items }
  }

  async readQueue(
    targets: readonly InspectorCardTarget[],
    coverage: { expected: number | null; paging_complete: boolean; paging_reason?: string | null },
    options: InspectorQueueReadOptions,
  ): Promise<{ report: QueueReport; packets: ReviewPacket[] }> {
    const results = await runWithConcurrency(targets, Math.min(4, options.concurrency ?? 4), async target => {
      try {
        const packet = await this.readCard(target.id, {
          readAttachmentPreviews: options.read_attachment_previews,
          now: options.now,
        })
        return { target, packet, error: null as string | null }
      } catch (error) {
        return {
          target,
          packet: undefined,
          error: error instanceof Error ? error.message : 'Card read failed',
        }
      }
    })

    const validPackets = attachSharedFixLinks(
      results.flatMap(result => (result.packet ? [result.packet] : [])),
    )
    const packetByKey = new Map(validPackets.map(packet => [packet.card_key, packet]))

    const report = buildQueueReport({
      snapshot_id: options.snapshot_id,
      taken_at: options.now?.(),
      expected: coverage.expected,
      paging_complete: coverage.paging_complete,
      paging_reason: coverage.paging_reason,
      entries: results.map(result => ({
        card_key: result.target.key,
        card_title: result.target.title,
        packet: result.packet ? (packetByKey.get(result.packet.card_key) ?? result.packet) : undefined,
        error: result.error,
      })),
    })

    return { report, packets: validPackets }
  }
}
