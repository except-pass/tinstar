import { textHash } from './savedInput'
import { assembleReviewPacket, type AssembleReviewPacketInput } from '../inspector/assemblePacket'
import type { ReviewerInput } from './review'
import { createMcpJiraReader } from '../inspector/reviewer/opener'
import type { RawWorkCardRecord } from '../inspector/reviewer/types'

import { readFile } from 'node:fs/promises'
import type { ReviewPacket } from '../../shared/reviewPacket'
import type { TinsnipsHold, TinsnipsMediaDescriptor } from '../../shared/tinsnipsApi'
import { buildRelation, sourceBuild } from './chapters/plan'
import { TinsnipsNotFoundError } from './errors'
import { holdFromCard, holdFromText } from './hold'
import { InspectorReader, parseContractReadback, type InspectorCardTarget, type InspectorContractReader } from '../inspector/reader'
import { JiraWriteError } from '../reconciliation/jira'
import type { JiraAttachmentSummary, JiraWork } from '../reconciliation/jiraWork'
import { jiraAttachmentMaxBytes, ownerReservationSchema, tinsnipsMediaMaxBytes } from '../reconciliation/jiraWorkRules'
import type { LoadedTinsnipsConfig } from './config'

export interface OpenedMedia {
  status: number
  headers: Record<string, string>
  body: ReadableStream<Uint8Array> | Buffer | null
  closedReason: string | null
}

export interface CardListResult {
  targets: Array<InspectorCardTarget & { lastEdited?: string | null; queueMeta?: import('../../shared/tinsnipsApi').ReviewQueueMeta }>
  expected: number | null
  complete: boolean
  reason: string | null
}

export interface CardFacts {
  description?: string | null
  area: string | null
  card_url: string | null
  parent: { label: string; key: string; url: string | null } | null
  /** Another card or person can lift a blocker without this card being edited. */
  has_blocker?: boolean
}

function parentFacts(card?: { url?: string; epic?: unknown; initiative?: unknown }): CardFacts {
  for (const ref of [card?.epic, card?.initiative]) {
    if (!ref || typeof ref !== 'object') continue
    const { title, key, url } = ref as Record<string, unknown>
    if (typeof title !== 'string' || !title.trim()) continue
    return {
      area: title.trim(),
      card_url: card?.url ?? null,
      parent: typeof key === 'string' && key ? { key, label: title, url: typeof url === 'string' ? url : null } : null,
    }
  }
  return { area: null, card_url: card?.url ?? null, parent: null }
}

export interface CardSource {
  readonly kind: 'live' | 'isolated'
  readonly label: string | null
  readonly jiraTarget?: JiraWork
  listReviewCards(): Promise<CardListResult>
  reviewerInput?(target: InspectorCardTarget): Promise<ReviewerInput>
  readPacket(target: InspectorCardTarget): Promise<ReviewPacket>
  resolveCard?(cardKey: string): Promise<InspectorCardTarget | null>
  readFacts?(target: InspectorCardTarget): Promise<CardFacts>
  readHold?(target: InspectorCardTarget): Promise<TinsnipsHold | null>
  /** Throws when the attachments could not be listed. For playing, such a list is empty. */
  listMedia?(target: InspectorCardTarget, packet: ReviewPacket): Promise<TinsnipsMediaDescriptor[]>
  openMedia?(target: InspectorCardTarget, mediaId: string, range?: string, signal?: AbortSignal): Promise<OpenedMedia>
}

// Older attachment endpoints return the whole bounded file even when the player seeks.
export function bufferedMedia(bytes: Buffer, mime: string, range?: string): OpenedMedia {
  const headers = { 'Content-Type': mime, 'Content-Length': String(bytes.length), 'Accept-Ranges': 'bytes' }
  if (!range) return { status: 200, headers, body: bytes, closedReason: null }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  const start = match?.[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match?.[2]))
  const end = match?.[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1
  if (!Number.isSafeInteger(start) || start > end) {
    return { status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` }, body: null, closedReason: 'Range not satisfiable' }
  }
  const body = bytes.subarray(start, end + 1)
  return { status: 206, body, closedReason: null, headers: {
    ...headers, 'Content-Length': String(body.length), 'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
  } }
}

export function configuredSource(config: Pick<LoadedTinsnipsConfig, 'source' | 'remote'>, jira?: () => CardSource): CardSource {
  if (config.source === 'jira' && jira) return jira()
  if (config.source === 'remote' && config.remote) return new RemoteTinStarSource(config.remote)
  return new MemoryCardSource('live', [])
}

export class MemoryCardSource implements CardSource {
  jiraTarget?: JiraWork

  constructor(
    readonly kind: 'live' | 'isolated',
    private packets: ReviewPacket[],
    readonly label: string | null = kind === 'isolated' ? 'Isolated review record' : null,
    private holds: Record<string, string> = {},
    protected mediaBytes: Record<string, Buffer> = {},
    private mediaMimes: Record<string, string> = {},
    private coverage: { complete: boolean; reason: string | null } | null = null,
  ) {}

  replace(packets: ReviewPacket[]) {
    this.packets = packets
  }

  async listReviewCards(): Promise<CardListResult> {
    return {
      targets: this.packets.map(packet => ({
        id: packet.card_key,
        key: packet.card_key,
        title: packet.card_title,
      })),
      expected: this.packets.length,
      complete: this.coverage?.complete ?? !(this.kind === 'live' && this.packets.length === 0),
      reason: this.coverage?.reason ?? (this.kind === 'live' && this.packets.length === 0 ? 'No review source is configured' : null),
    }
  }

  async resolveCard(cardKey: string): Promise<InspectorCardTarget | null> {
    const packet = this.packets.find(item => item.card_key === cardKey)
    return packet ? { id: packet.card_key, key: packet.card_key, title: packet.card_title } : null
  }

  async readPacket(target: InspectorCardTarget): Promise<ReviewPacket> {
    const packet = this.packets.find(item => item.card_key === target.key || item.card_key === target.id)
    if (!packet) throw new Error(`Card ${target.key} unavailable`)
    return structuredClone(packet)
  }

  async readFacts(_target: InspectorCardTarget): Promise<CardFacts> {
    return { area: null, card_url: null, parent: null }
  }

  async readHold(target: InspectorCardTarget): Promise<TinsnipsHold | null> {
    return holdFromText(this.holds[target.key] ?? null)
  }

  async listMedia(target: InspectorCardTarget, packet: ReviewPacket): Promise<TinsnipsMediaDescriptor[]> {
    return packet.evidence.flatMap(item => {
      const media = item.media.length ? item.media : [{ kind: 'video', url: null, caption: item.evidence_id }]
      return media.map((entry, index) => ({
        media_id: `${item.evidence_id}-${index + 1}`,
        card_key: packet.card_key,
        filename: entry.caption.slice(0, 256) || item.evidence_id,
        mime_type: this.mediaMimes[`${target.key}:${item.evidence_id}-${index + 1}`] ?? 'application/octet-stream',
        size_bytes: this.mediaBytes[`${target.key}:${item.evidence_id}-${index + 1}`]?.byteLength ?? 64,
        duration_s: entry.kind === 'video' ? 42 : null,
        access: item.access.status,
        access_reason: item.access.reason,
        current: item.build_revision === packet.build.revision && item.access.status === 'available',
        media_url: `/api/tinsnips/media/${encodeURIComponent(packet.card_key)}/${encodeURIComponent(`${item.evidence_id}-${index + 1}`)}`,
      }))
    })
  }

  async openMedia(target: InspectorCardTarget, mediaId: string, range?: string): Promise<OpenedMedia> {
    const packet = await this.readPacket(target)
    const descriptor = (await this.listMedia(target, packet)).find(item => item.media_id === mediaId)
    if (!descriptor) return { status: 404, headers: {}, body: null, closedReason: 'Media is not on this card' }
    if (descriptor.access !== 'available' || !descriptor.current) {
      return { status: 403, headers: {}, body: null, closedReason: descriptor.access_reason ?? 'This source cannot be opened' }
    }
    const bytes = this.mediaBytes[`${target.key}:${mediaId}`] ?? Buffer.alloc(descriptor.size_bytes ?? 64, 1)
    return bufferedMedia(bytes, descriptor.mime_type, range)
  }
}

export class JiraCardSource implements CardSource {
  readonly kind = 'live' as const
  readonly label = null
  private readonly reader: InspectorReader
  private readonly targets = new Map<string, InspectorCardTarget>()

  constructor(
    readonly jiraTarget: JiraWork,
    private readonly listTargets: () => Promise<CardListResult>,
    contracts?: InspectorContractReader,
    private readonly testCardKeys?: () => Promise<string[]>,
  ) {
    this.reader = new InspectorReader(jiraTarget, contracts)
  }

  async listReviewCards(): Promise<CardListResult> {
    const list = await this.listTargets()
    for (const target of list.targets) this.targets.set(target.key, target)
    return list
  }

  async resolveCard(cardKey: string): Promise<InspectorCardTarget | null> {
    if (this.testCardKeys && !(await this.testCardKeys()).includes(cardKey)) {
      throw new TinsnipsNotFoundError(`Card ${cardKey} is not in the current queue`)
    }
    return this.targets.get(cardKey) ?? (await this.listReviewCards()).targets.find(row => row.key === cardKey) ?? null
  }

  async reviewerInput(target: InspectorCardTarget): Promise<ReviewerInput> {
    const record = await this.jiraTarget.get(target.id, true)
    if (!record.card || record.card.key !== target.key || record.card.status !== 'Ready for Review') throw new Error('Review unavailable')
    const notes = await this.jiraTarget.allNotes(target.id)
    return { record: { ...record, comments: notes.comments, more_comments: !notes.complete } as RawWorkCardRecord,
      deps: {
        jiraReader: async key => {
          if (this.testCardKeys && !(await this.testCardKeys()).includes(key)) return null
          const linked = await this.jiraTarget.readCardByKey(key).catch(error => {
            if (error instanceof JiraWriteError && error.status === 404) return null
            throw error
          })
          if (!linked) return null
          return await this.jiraTarget.get(linked.id, true) as RawWorkCardRecord
        },
        attachmentReader: {
          list: id => this.jiraTarget.listAttachments(id),
          download: async (id, attachment, limit) => (await this.jiraTarget.readAttachmentContent(id, attachment, limit)).content,
        },
      } }
  }

  async readPacket(target: InspectorCardTarget): Promise<ReviewPacket> {
    let text_version: string | undefined
    let card_updated_at: string | undefined
    const packet = await this.reader.readCard(target.id, { readAttachmentPreviews: true, trustIndependentComments: false,
      onCard: card => {
        text_version = textHash({ name: card.title, description: card.description, status: card.status })
        card_updated_at = card.updated_at
      } })
    if (packet.card_key !== target.key) throw new Error('Card identity changed')
    return { ...packet, text_version, ...(card_updated_at ? { card_updated_at } : {}) }
  }

  async readFacts(target: InspectorCardTarget): Promise<CardFacts> {
    const result = await this.jiraTarget.get(target.id, false)
    if (result.outcome !== 'available' || !result.card) return { area: null, card_url: null, parent: null }
    return { ...parentFacts(result.card), description: result.card.description,
      has_blocker: Boolean(result.card.blocker || (result.card as { prerequisite?: unknown }).prerequisite) }
  }

  playbackMedia(target: InspectorCardTarget) { return this.readPacket(target).then(packet => this.listMedia(target, packet)).catch(() => []) }

  async listMedia(target: InspectorCardTarget, packet?: ReviewPacket): Promise<TinsnipsMediaDescriptor[]> {
    const attachments = await this.jiraTarget.listAttachments(target.id)
    const items: TinsnipsMediaDescriptor[] = attachments
      .filter(item => !/^tinstar-contract-[a-f0-9-]+\.json$/i.test(item.filename))
      .map(item => ({
        media_id: item.id,
        card_key: target.key,
        filename: item.filename,
        mime_type: item.mime_type || 'application/octet-stream',
        size_bytes: item.size,
        duration_s: null,
        access: 'available' as const,
        access_reason: null,
        current: false,
        media_url: `/api/tinsnips/media/${encodeURIComponent(target.key)}/${encodeURIComponent(item.id)}`,
      }))
    if (!packet) return items
    return items.map(item => ({
      ...item,
      current: buildRelation(sourceBuild(packet, item, items), packet.build.revision) === 'same',
    }))
  }

  async openMedia(target: InspectorCardTarget, mediaId: string, range?: string, signal?: AbortSignal): Promise<OpenedMedia> {
    try {
      const opened = await this.jiraTarget.streamAttachmentContent(target.id, mediaId, { range, maxBytes: tinsnipsMediaMaxBytes, signal })
      return { status: opened.status, headers: opened.headers, body: opened.body, closedReason: null }
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 0
      if (status === 401 || status === 403) {
        return { status: 403, headers: {}, body: null, closedReason: 'This source cannot be opened' }
      }
      if (status === 416) return { status, headers: {}, body: null, closedReason: 'Range not satisfiable' }
      if (status === 404) return { status: 404, headers: {}, body: null, closedReason: 'Media not found' }
      return { status: 502, headers: {}, body: null, closedReason: 'Media read failed' }
    }
  }

  async readHold(target: InspectorCardTarget): Promise<TinsnipsHold | null> {
    const result = await this.jiraTarget.get(target.id, false)
    if (result.outcome !== 'available' || !result.card) return { kind: 'unreadable', text: 'Card hold could not be read' }
    if (result.card.status !== 'Ready for Review') return { kind: 'other', text: 'Card left review' }
    return holdFromCard(result.card as {
      status?: string
      decision_questions?: unknown
      blocker?: unknown
      follow_on_hold?: string | null
      prerequisite?: { state?: string | null } | null
    })
  }
}

async function mcpCall(address: string, token: string, callerName: string, name: string, args: unknown) {
  const response = await fetch(`${address.replace(/\/+$/, '')}/api/reconciliation/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Tinstar-Caller': callerName,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  if (!response.ok) throw new Error(`Tin Star read failed (${response.status})`)
  const body = await response.json() as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } }
  if (body.error?.message) throw new Error(body.error.message)
  if (body.result?.isError) throw new Error('Read tool failed')
  const text = body.result?.content?.[0]?.text
  if (!text) throw new Error('Tin Star read returned no content')
  return JSON.parse(text) as Record<string, unknown>
}

export class RemoteTinStarSource implements CardSource {
  readonly kind = 'live' as const
  readonly label = null

  constructor(private readonly remote: NonNullable<LoadedTinsnipsConfig['remote']>) {}
  private readonly targets = new Map<string, CardListResult['targets'][number]>()
  private readonly copies = new Map<string, RawWorkCardRecord>()

  private async token() {
    return (await readFile(this.remote.tokenFile, 'utf8')).trim()
  }

  async listReviewCards(): Promise<CardListResult> {
    const token = await this.token()
    const targets: CardListResult['targets'] = []
    let offset = 0
    let expected: number | null = null
    const gaps: string[] = []
    const seen = new Set<string>()
    for (;;) {
      const search = await mcpCall(this.remote.address, token, this.remote.callerName, 'search_work', {
        statuses: ['Ready for Review'],
        limit: 100,
        offset,
      })
      const records = Array.isArray(search.records) ? search.records as Array<{ card?: { id?: string; source?: { last_edited_time?: string; source?: { displayKey?: string }; properties?: { Name?: { value?: string } } } } }> : []
      expected ??= typeof search.total === 'number' ? search.total : records.length
      const coverage = search.coverage as { intentions?: { status?: string; coverage?: string; sources?: Array<{ source?: string; status?: string; coverage?: string; hasMore?: boolean }> } } | undefined
      const board = coverage?.intentions
      if (!board) gaps.push('Board search coverage is unavailable')
      if (board && (board.status !== 'fresh' || board.coverage !== 'complete')) {
        gaps.push(`Board search ${board.status ?? 'unknown'}, coverage ${board.coverage ?? 'unknown'}`)
      }
      for (const source of board?.sources ?? []) {
        if (source.status !== 'fresh' || source.coverage !== 'complete' || source.hasMore) {
          gaps.push(`${source.source ?? 'source'} search ${source.status ?? 'unknown'}, coverage ${source.coverage ?? 'unknown'}${source.hasMore ? ', more cards available' : ''}`)
        }
      }
      for (const row of records) {
        const id = row.card?.id
        const key = row.card?.source?.source?.displayKey
        if (!id || !key) {
          gaps.push('A review card was missing its identity')
          continue
        }
        // The order can shift between pages. A repeated card means another one was missed,
        // and the count then reports the queue as incomplete.
        if (seen.has(id)) continue
        seen.add(id)
        const target = { id, key, lastEdited: row.card?.source?.last_edited_time, title: String(row.card?.source?.properties?.Name?.value ?? key) }
        this.targets.set(key, target)
        targets.push(target)
      }
      const next = typeof search.next_offset === 'number' ? search.next_offset : null
      if (next === null || next >= (expected ?? 0) || records.length === 0) break
      if (next <= offset) { gaps.push('Queue paging was interrupted'); break }
      offset = next
    }
    return {
      targets,
      expected,
      complete: gaps.length === 0,
      reason: gaps.length ? gaps.join('; ') : null,
    }
  }

  async resolveCard(cardKey: string): Promise<InspectorCardTarget | null> {
    const target = this.targets.get(cardKey)
    if (target) return target
    const listed = await this.listReviewCards()
    return listed.targets.find(item => item.key === cardKey || item.id === cardKey) ?? null
  }

  async readHold(target: InspectorCardTarget): Promise<TinsnipsHold | null> {
    const record = await mcpCall(this.remote.address, await this.token(), this.remote.callerName, 'get_work', {
      card_id: target.id, details: false,
    })
    const { card } = record as unknown as RawWorkCardRecord
    if ((record.outcome && record.outcome !== 'available') || card?.id !== target.id || card.key !== target.key || !card.status) {
      return { kind: 'unreadable', text: 'Card hold could not be read' }
    }
    if (card.status !== 'Ready for Review') return { kind: 'other', text: 'Card left review' }
    return holdFromCard(card)
  }

  async readFacts(target: InspectorCardTarget): Promise<CardFacts> {
    const card = this.copies.get(target.id)?.card
    return { ...parentFacts(card), description: card?.description,
      has_blocker: Boolean(card?.blocker || (card as { prerequisite?: unknown } | undefined)?.prerequisite) }
  }

  private async attachments(target: InspectorCardTarget) {
    const url = new URL(this.remote.address.replace(/\/+$/, '') + '/api/reconciliation/attachments')
    url.searchParams.set('card_id', target.id)
    const response = await fetch(url, { headers: { Authorization: `Bearer ${await this.token()}`, 'X-Tinstar-Caller': this.remote.callerName } })
    if (!response.ok) throw new Error('Attachment inventory unavailable')
    const result = await response.json() as { data: { attachments: JiraAttachmentSummary[] } }
    return result.data.attachments.filter(item => !/^tinstar-contract-[a-f0-9-]+\.json$/i.test(item.filename))
  }

  playbackMedia(target: InspectorCardTarget) { return this.readPacket(target).then(packet => this.listMedia(target, packet)).catch(() => []) }

  async listMedia(target: InspectorCardTarget, packet?: ReviewPacket): Promise<TinsnipsMediaDescriptor[]> {
    const items: TinsnipsMediaDescriptor[] = (await this.attachments(target)).map(item => ({
      media_id: item.id, card_key: target.key, filename: item.filename, mime_type: item.mime_type,
      size_bytes: item.size, duration_s: null, access: 'available', access_reason: null, current: false,
      media_url: `/api/tinsnips/media/${encodeURIComponent(target.key)}/${item.id}`,
    }))
    if (!packet) return items
    return items.map(item => ({
      ...item,
      current: buildRelation(sourceBuild(packet, item, items), packet.build.revision) === 'same',
    }))
  }

  async reviewerInput(target: InspectorCardTarget): Promise<ReviewerInput> {
    const record = this.copies.get(target.id)
    if (record?.card.status !== 'Ready for Review') throw new Error('Review unavailable')
    const token = await this.token()
    return { record, deps: { serverUrl: this.remote.address, serverToken: token,
      jiraReader: createMcpJiraReader(
        async (name, args) => mcpCall(this.remote.address, await this.token(), this.remote.callerName, name, args),
        { resolveKnownId: key => this.targets.get(key)?.id },
      ) } }
  }

  async readPacket(target: InspectorCardTarget): Promise<ReviewPacket> {
    const record = await mcpCall(this.remote.address, await this.token(), this.remote.callerName, 'get_work', {
      card_id: target.id, details: true, implementation_contract: { offset: 0, limit: 20 },
    })
    const attachments = await this.attachments(target).catch(() => null)
    const copy = record as unknown as RawWorkCardRecord
    if (copy.card?.key !== target.key || copy.card.id !== target.id) throw new Error('Card identity changed')
    this.copies.set(target.id, copy)
    return packetFromCopy({ ...record, attachments })
  }

  async openMedia(target: InspectorCardTarget, mediaId: string, range?: string, signal?: AbortSignal): Promise<OpenedMedia> {
    const token = await this.token()
    const cardId = this.targets.get(target.key)?.id ?? target.id
    const url = `${this.remote.address.replace(/\/+$/, '')}/api/reconciliation/attachments?card_id=${encodeURIComponent(cardId)}&attachment_id=${encodeURIComponent(mediaId)}`
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Tinstar-Caller': this.remote.callerName,
        ...(range ? { Range: range } : {}),
      },
      signal,
    })
    if (response.status === 200 && range && response.body) {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of response.body as import('node:stream/web').ReadableStream<Uint8Array>) {
        total += chunk.byteLength
        if (total > jiraAttachmentMaxBytes) return { status: 403, headers: {}, body: null, closedReason: 'Attachment exceeds the buffered read limit.' }
        chunks.push(Buffer.from(chunk))
      }
      return bufferedMedia(Buffer.concat(chunks), response.headers.get('content-type') ?? 'application/octet-stream', range)
    }
    if (!response.ok) await response.body?.cancel()
    if (response.status === 413) {
      return { status: 403, headers: {}, body: null, closedReason: 'This recording is larger than the current Tin Star read and stays closed until the streamed owner read is available' }
    }
    if (!response.ok) {
      return { status: response.status === 404 ? 404 : 403, headers: {}, body: null, closedReason: 'This source cannot be opened' }
    }
    return {
      status: response.status,
      headers: {
        'Content-Type': response.headers.get('content-type') ?? 'application/octet-stream',
        ...(response.headers.get('content-range') ? { 'Content-Range': response.headers.get('content-range')! } : {}),
        ...(response.headers.get('accept-ranges') ? { 'Accept-Ranges': response.headers.get('accept-ranges')! } : {}),
        ...(response.headers.get('content-length') ? { 'Content-Length': response.headers.get('content-length')! } : {}),
      },
      body: response.body,
      closedReason: null,
    }
  }
}

export function packetFromCopy(copy: Record<string, unknown>) {
  const record = copy as unknown as RawWorkCardRecord
  const card = record.card
  if (!card?.id || !card.key || !card.status) throw new Error('Card identity unavailable')
  const attachments = (copy.attachments as JiraAttachmentSummary[] | null)?.filter(item => !/^tinstar-contract-[a-f0-9-]+\.json$/i.test(item.filename))
  const updated = String(card.updated_at ?? card.last_edited_time ?? '')
  const gaps: string[] = []
  if (!record.changelog) gaps.push('Status history unavailable')
  if (!record.comments || record.more_comments) gaps.push('Comment history incomplete')
  if (!attachments) gaps.push('Attachment list unavailable')
  let contract = null
  try { contract = parseContractReadback(record.implementation_contract) }
  catch { gaps.push('Contract unavailable') }
  const input: AssembleReviewPacketInput = {
    card: { id: card.id, key: card.key, title: card.name ?? card.key, status: card.status, url: card.url,
      updated_at: updated, owner: card.owner, description: card.description,
      owner_reservations: ownerReservationSchema.array().optional().parse(card.owner_reservations),
      epic: card.epic as AssembleReviewPacketInput['card']['epic'],
      initiative: card.initiative as AssembleReviewPacketInput['card']['initiative'],
      links: card.links as AssembleReviewPacketInput['card']['links'] },
    contract,
    comments: { items: (record.comments ?? []).map(item => ({ ...item, body: item.body ?? '' })),
      complete: Boolean(record.comments) && !record.more_comments, truncated_reason: record.more_comments ? 'Comment history truncated' : null },
    attachments: attachments ? { status: 'available', items: attachments.map(item => ({ ...item, access: 'available' })) }
      : { status: 'unavailable', reason: 'Attachment list unavailable' },
    description_history: record.changelog?.filter(item => item.field === 'description').map(item => ({
      occurred_at: item.created_at, description: item.to,
    })),
    status_history: record.changelog?.filter(item => item.field === 'status').map(item => ({
      entry_id: item.id, from: item.from, to: item.to, occurred_at: item.created_at,
    })),
  }
  return { ...assembleReviewPacket(input, { trustIndependentComments: false }), text_version: textHash(card), read_gaps: gaps,
    read_failed: !record.comments || !attachments || gaps.includes('Contract unavailable') }
}
