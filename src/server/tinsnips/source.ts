import { readFile } from 'node:fs/promises'
import type { ReviewPacket } from '../../shared/reviewPacket'
import { InspectorReader, type InspectorCardTarget, type InspectorContractReader } from '../inspector/reader'
import type { JiraWork } from '../reconciliation/jiraWork'
import type { LoadedTinsnipsConfig } from './config'

export interface CardListResult {
  targets: InspectorCardTarget[]
  expected: number | null
  complete: boolean
  reason: string | null
}

export interface CardSource {
  readonly kind: 'live' | 'isolated'
  readonly label: string | null
  listReviewCards(): Promise<CardListResult>
  readPacket(target: InspectorCardTarget): Promise<ReviewPacket>
  readHold?(target: InspectorCardTarget): Promise<string | null>
}

export class MemoryCardSource implements CardSource {
  constructor(
    readonly kind: 'live' | 'isolated',
    private packets: ReviewPacket[],
    readonly label: string | null = kind === 'isolated' ? 'Isolated review record' : null,
    private holds: Record<string, string> = {},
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
      complete: true,
      reason: null,
    }
  }

  async readPacket(target: InspectorCardTarget): Promise<ReviewPacket> {
    const packet = this.packets.find(item => item.card_key === target.key || item.card_key === target.id)
    if (!packet) throw new Error(`Card ${target.key} unavailable`)
    return structuredClone(packet)
  }

  async readHold(target: InspectorCardTarget): Promise<string | null> {
    return this.holds[target.key] ?? null
  }
}

export class JiraCardSource implements CardSource {
  readonly kind = 'live' as const
  readonly label = null
  private readonly reader: InspectorReader

  constructor(
    private readonly jira: JiraWork,
    private readonly listTargets: () => Promise<CardListResult>,
    contracts?: InspectorContractReader,
  ) {
    this.reader = new InspectorReader(jira, contracts)
  }

  listReviewCards(): Promise<CardListResult> {
    return this.listTargets()
  }

  async readPacket(target: InspectorCardTarget): Promise<ReviewPacket> {
    return this.reader.readCard(target.id, { readAttachmentPreviews: true })
  }

  async readHold(target: InspectorCardTarget): Promise<string | null> {
    const result = await this.jira.get(target.id, false)
    if (result.outcome !== 'available' || !result.card) return 'Card hold could not be read'
    const card = result.card as { status?: string; blocker?: unknown; follow_on_hold?: string | null }
    if (card.status === 'Decision') return 'Card is waiting on a decision'
    if (card.status === 'Waiting For') return 'Card is waiting'
    if (card.follow_on_hold) return card.follow_on_hold
    if (card.blocker) return 'Card has an unresolved blocker'
    return null
  }
}

async function mcpCall(address: string, token: string, callerName: string, name: string, args: unknown) {
  const response = await fetch(`${address.replace(/\/+$/, '')}/api/reconciliation/mcp`, {
    method: 'POST',
    headers: {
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
  const text = body.result?.content?.[0]?.text
  if (!text) throw new Error('Tin Star read returned no content')
  return JSON.parse(text) as Record<string, unknown>
}

export class RemoteTinStarSource implements CardSource {
  readonly kind = 'live' as const
  readonly label = null

  constructor(private readonly remote: NonNullable<LoadedTinsnipsConfig['remote']>) {}

  private async token() {
    return (await readFile(this.remote.tokenFile, 'utf8')).trim()
  }

  async listReviewCards(): Promise<CardListResult> {
    const token = await this.token()
    const targets: InspectorCardTarget[] = []
    let offset = 0
    let expected: number | null = null
    const gaps: string[] = []
    for (;;) {
      const search = await mcpCall(this.remote.address, token, this.remote.callerName, 'search_work', {
        statuses: ['Ready for Review'],
        limit: 100,
        offset,
      })
      const records = Array.isArray(search.records) ? search.records as Array<{ card?: { id?: string; source?: { source?: { displayKey?: string } }; properties?: { Name?: { value?: string } } } }> : []
      expected ??= typeof search.total === 'number' ? search.total : records.length
      for (const row of records) {
        const id = row.card?.id
        const key = row.card?.source?.source?.displayKey
        if (!id || !key) {
          gaps.push('A review card was missing its identity')
          continue
        }
        targets.push({ id, key, title: String(row.card?.properties?.Name?.value ?? key) })
      }
      const next = typeof search.next_offset === 'number' ? search.next_offset : null
      if (next === null || next >= (expected ?? 0) || records.length === 0) break
      offset = next
    }
    return {
      targets,
      expected,
      complete: gaps.length === 0,
      reason: gaps.length ? gaps.join('; ') : null,
    }
  }

  async readPacket(target: InspectorCardTarget): Promise<ReviewPacket> {
    const token = await this.token()
    const record = await mcpCall(this.remote.address, token, this.remote.callerName, 'get_work', {
      card_id: target.id,
      details: true,
    })
    const { assembleReviewPacket } = await import('../inspector/assemblePacket')
    const card = record.card as { id?: string; key?: string; name?: string; status?: string; url?: string; last_edited_time?: string; description?: string } | undefined
    if (!card?.id) throw new Error(`Card ${target.key} unavailable`)
    const comments = Array.isArray(record.comments) ? record.comments as Array<{ id?: string; body?: string; created_at?: string; author_id?: string }> : []
    return assembleReviewPacket({
      card: {
        id: card.id,
        key: card.key ?? target.key,
        title: card.name ?? target.title,
        status: card.status ?? 'Ready for Review',
        url: card.url ?? null,
        updated_at: card.last_edited_time ?? new Date().toISOString(),
        description: card.description ?? null,
      },
      contract: null,
      comments: {
        items: comments.map(comment => ({
          id: String(comment.id ?? ''),
          body: comment.body ?? '',
          created_at: comment.created_at ?? new Date().toISOString(),
          author_id: comment.author_id ?? null,
        })),
        complete: record.more_comments !== true,
        truncated_reason: record.more_comments === true ? 'Comment history was truncated' : null,
      },
      attachments: { status: 'available', items: [] },
      status_history: [],
    })
  }
}
