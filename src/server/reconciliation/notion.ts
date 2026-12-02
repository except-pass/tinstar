import { checkInTime } from '../../shared/checkIn'
import { CachedObservation, retainMissing } from './observation'
import { record, text } from './values'
import { FIRST_MATE_TASKS, readWorkerLinks, type WorkerLinks } from './workerLinks'
import type { ReconciliationConfig } from './config'
import { NotionQueueTimeoutError, type NotionFetch } from './notionApi'
export interface WorkScope { owner?: string; statuses?: string[]; initiative?: string; epic?: string; checkpoint_before?: string; history?: boolean }

// Malformed hyphen strings must not normalize into supposedly canonical links.
const UUID = /^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/
export const notionPageId = (value: unknown): string | null =>
  typeof value === 'string' && UUID.test(value) ? value.replaceAll('-', '').toLowerCase() : null
const PROPERTY_NAMES = [
  'Name', 'Status', 'Owner', 'Last touched by', 'Will action', 'Parent item', 'Sub-item',
  'Link', 'Waiting For', 'Waiting For Type', 'Waiting For ID', 'Delegated To', 'Next check-in', 'Due Date', 'Start Date', 'Priority', 'Area', 'Sub-area', 'Attention',
  'Next action', 'Next Action', 'Evidence', 'Initiative', 'Epic', 'GitHub', 'GitHub PRs', 'Pull requests', 'Requires production verification', FIRST_MATE_TASKS,
]

function property(value: unknown, name: string): { id: string | null; type: string | null; value: unknown; hasMore: boolean; workerLinks?: WorkerLinks } {
  const p = record(value)
  const type = text(p.type)
  let result: unknown = null
  if (type === 'select' || type === 'status') result = text(record(p[type]).name)
  else if (type === 'multi_select') result = Array.isArray(p.multi_select) ? p.multi_select.map(v => text(record(v).name)).filter(Boolean) : null
  else if (type === 'title' || type === 'rich_text') result = Array.isArray(p[type])
    ? p[type].map(v => text(record(v).plain_text) ?? text(record(record(v).text).content) ?? '').join('') : null
  else if (type === 'relation') result = Array.isArray(p.relation) ? p.relation.map(v => notionPageId(record(v).id)).filter(Boolean) : null
  else if (type === 'checkbox') result = typeof p.checkbox === 'boolean' ? p.checkbox : null
  else if (type === 'url') result = text(p.url)
  else if (type === 'date') result = p.date === null ? null : { start: text(record(p.date).start), end: text(record(p.date).end), time_zone: text(record(p.date).time_zone) }
  return { id: text(p.id), type, value: result, hasMore: p.has_more === true,
    ...(name === FIRST_MATE_TASKS ? { workerLinks: readWorkerLinks(value) } : {}) }
}

export function notionCard(value: unknown, includeClassificationContext = false) {
  const p = record(value)
  const id = notionPageId(p.id)
  if (!id || typeof p.last_edited_time !== 'string' || !p.properties || p.object !== 'page') throw new Error('invalid Notion page')
  const properties = record(p.properties)
  return {
    id, url: text(p.url), last_edited_time: p.last_edited_time,
    archived: p.archived === true, in_trash: p.in_trash === true,
    properties: Object.fromEntries((includeClassificationContext ? [...PROPERTY_NAMES, 'Brief', 'Description'] : PROPERTY_NAMES)
      .filter(name => name in properties).map(name => [name, property(properties[name], name)])),
  }
}

export class NotionCardReadError extends Error {
  constructor(readonly transient: boolean, status: number) { super(`Notion card read failed (HTTP ${status})`) }
}

export class NotionCardBoardMismatch extends Error {
  constructor() { super('Notion card identity or source changed') }
}

const directFetch: NotionFetch = (input, init, timeoutMs = 5_000) => fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) })

/** Exact uncached page read used before inbox delivery and for closure.
 * Cached scene data cannot authorize either. */
export async function readNotionCard(config: ReconciliationConfig['notion'], id: string, fetcher: NotionFetch = directFetch, signal?: AbortSignal) {
  if (!config || notionPageId(id) !== id) throw new Error('Notion card unavailable')
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      const card = await readNotionCardOnce(config, id, fetcher, signal)
      signal?.throwIfAborted()
      return card
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof NotionQueueTimeoutError) throw error
      const transient = error instanceof NotionCardReadError ? error.transient
        : error instanceof TypeError || error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
      if (!transient || attempt >= 2) throw error
      await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt))
    }
  }
}

async function readNotionCardOnce(config: NonNullable<ReconciliationConfig['notion']>, id: string, fetcher: NotionFetch, signal?: AbortSignal) {
  const response = await fetcher(`https://api.notion.com/v1/pages/${id}`, { redirect: 'error', signal,
    headers: { Authorization: `Bearer ${config.token}`, 'Notion-Version': '2025-09-03' } }, 5_000)
  if (!response.ok) {
    await response.body?.cancel()
    throw new NotionCardReadError(response.status === 408 || response.status === 429 || response.status >= 500 && response.status < 600, response.status)
  }
  if (!response.body) throw new Error('Notion card read failed')
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > 4 * 1024 * 1024) throw new Error('Notion card response too large')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  const raw = record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  const result = notionCard(raw)
  const parent = record(raw.parent)
  if (result.id !== id) throw new Error('Notion card identity or source changed')
  const parentBoard = notionPageId(parent.data_source_id)
  if (parentBoard !== notionPageId(config.dataSourceId)) {
    if (parentBoard || notionPageId(parent.page_id) || notionPageId(parent.database_id) || parent.workspace === true) {
      throw new NotionCardBoardMismatch()
    }
    throw new Error('Notion card identity or source changed')
  }
  return result
}

// 2,000 cards leaves room beyond the current board size without unbounded
// pagination. Schema, query pages and relation reads still share one 20s deadline.
export const NOTION_QUERY_PAGE_LIMIT = 20
export function notionObservation(config: ReconciliationConfig['notion'], fetcher: NotionFetch = fetch, scope: 'board' | 'check-ins' | WorkScope = 'board', backgroundFetch = fetcher, includeClassificationContext = false) {
  return new CachedObservation(async background => {
    if (!config) throw new Error('Notion is not configured')
    const send = background ? backgroundFetch : fetcher
    // One deadline across schema + pagination; no retries on the UI read path.
    const signal = AbortSignal.timeout(20_000)
    async function request(path: string, body?: unknown) {
      const response = await send(`https://api.notion.com/v1/${path}`, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${config!.token}`, 'Notion-Version': '2025-09-03', 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new Error('Notion request failed')
      // Bound bytes too, rather than trusting remote Content-Length.
      const reader = response.body?.getReader()
      if (!reader) throw new Error('Notion response missing')
      const chunks: Uint8Array[] = []
      let bytes = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (bytes > 4 * 1024 * 1024) throw new Error('Notion response too large')
          chunks.push(value)
        }
      } finally { await reader.cancel().catch(() => {}) }
      return record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    }
    const path = `data_sources/${config.dataSourceId}`
    const schema = await request(path)
    if (!schema.properties || schema.object !== 'data_source') throw new Error('invalid Notion schema')
    const schemaProperties = record(schema.properties)
    const properties = Object.fromEntries(Object.entries(schemaProperties).map(([name, value]) => {
      const p = record(value)
      const sourceOptions = record(p[String(p.type)]).options
      const options = ['select', 'status'].includes(String(p.type)) && Array.isArray(sourceOptions)
        ? sourceOptions.map(option => text(record(option).name)).filter((name): name is string => !!name) : []
      return [name, { id: text(p.id), type: text(p.type), options, relation: p.type === 'relation'
        ? { data_source_id: notionPageId(record(p.relation).data_source_id), database_id: notionPageId(record(p.relation).database_id) } : null }]
    }))
    const condition = (name: string, value: string) => {
      const type = properties[name]?.type
      if (type !== 'select' && type !== 'status') throw new Error('Unsupported check-in filter property')
      return { property: name, [type]: { equals: value } }
    }
    const clauses: unknown[] = []
    const work = typeof scope === 'object' ? scope : null
    const fieldCondition = (name: string, value: string) => {
      const type = properties[name]?.type
      if (!type || !['select', 'status', 'multi_select', 'relation', 'rich_text', 'title'].includes(type)) throw new Error(`Unsupported ${name} filter property`)
      return { property: name, [type]: { [type === 'multi_select' || type === 'relation' ? 'contains' : 'equals']: value } }
    }
    if (work) {
      if (work.owner) clauses.push(fieldCondition('Owner', work.owner))
      if (work.statuses) clauses.push({ or: work.statuses.map(status => condition('Status', status)) })
      else if (!work.history) clauses.push({ and: ['Done', 'Archived'].map(status => {
        const type = properties.Status?.type
        if (type !== 'select' && type !== 'status') throw new Error('Unsupported Status filter property')
        return { property: 'Status', [type]: { does_not_equal: status } }
      }) })
      if (work.initiative) clauses.push(fieldCondition('Initiative', work.initiative))
      if (work.epic) clauses.push(fieldCondition('Epic', work.epic))
      if (work.checkpoint_before) clauses.push({ property: 'Next check-in', date: { on_or_before: work.checkpoint_before } })
    }
    const filter = scope === 'check-ins' ? { and: [condition('Owner', 'Firstmate'), { or: [condition('Status', 'In Progress'), condition('Status', 'Waiting For')] }] }
      : clauses.length ? { and: clauses } : undefined
    const cards = new Map<string, ReturnType<typeof notionCard>>()
    let cursor: string | undefined
    let hasMore = false
    for (let page = 0; page < NOTION_QUERY_PAGE_LIMIT; page++) {
      const response = await request(`${path}/query`, { page_size: 100, ...(filter ? { filter } : {}), ...(cursor ? { start_cursor: cursor } : {}) })
      if (!Array.isArray(response.results) || typeof response.has_more !== 'boolean') throw new Error('invalid Notion query')
      for (const value of response.results) {
        const item = notionCard(value, includeClassificationContext)
        cards.set(item.id, item)
      }
      hasMore = response.has_more
      if (!hasMore) break
      const next = text(response.next_cursor)
      if (!next || next === cursor) throw new Error('invalid Notion cursor')
      cursor = next
    }
    const items = [...cards.values()].filter(card => {
      if (!work?.checkpoint_before) return true
      const date = card.properties['Next check-in']?.value as { start?: string; time_zone?: string } | null
      return !!date?.start && checkInTime(date.start, date.time_zone) <= Date.parse(work.checkpoint_before)
    })
    // Notion inlines at most 25 relation ids. Follow each has_more relation so a
    // finished card query can still report complete coverage. Cap the follow-up
    // at 10 pages per property and 20 requests per refresh: this read shares one
    // 20s deadline, and uncapped paging would blow that deadline. A read that
    // fails or hits either cap keeps the inline list and names the card/property.
    const relationBudget = { remaining: 20 }
    async function completeRelation(pageId: string, propertyId: string): Promise<string[] | null> {
      const ids: string[] = []
      let cursor: string | undefined
      for (let page = 0; page < 10; page++) {
        if (relationBudget.remaining <= 0) return null
        relationBudget.remaining -= 1
        const query = new URLSearchParams({ page_size: '100' })
        if (cursor) query.set('start_cursor', cursor)
        let body: Record<string, unknown>
        try {
          body = await request(`pages/${pageId}/properties/${propertyId}?${query}`)
        } catch {
          return null
        }
        if (!Array.isArray(body.results) || typeof body.has_more !== 'boolean') return null
        for (const value of body.results) {
          const row = record(value)
          if (row.type !== 'relation') return null
          const relationId = notionPageId(record(row.relation).id)
          if (!relationId) return null
          ids.push(relationId)
        }
        if (!body.has_more) return ids
        const next = text(body.next_cursor)
        if (!next || next === cursor) return null
        cursor = next
      }
      return null
    }
    // Eligibility needs the filtered page census, not unrelated hierarchy
    // expansion. Worker routing still uses the independent full-board graph.
    for (const item of scope === 'board' ? items : []) {
      for (const prop of Object.values(item.properties)) {
        if (prop.type !== 'relation' || !prop.hasMore || !prop.id) continue
        const ids = await completeRelation(item.id, prop.id)
        if (!ids) continue
        prop.value = ids
        prop.hasMore = false
      }
    }
    const truncatedRelations = items.flatMap(item => Object.entries(item.properties)
      .filter(([, p]) => p.hasMore).map(([name]) => ({ pageId: item.id, property: name })))
    const required = scope === 'check-ins' ? ['Owner', 'Status', 'Next check-in'] : work ? ['Name', 'Owner', 'Status', ...(work.checkpoint_before ? ['Next check-in'] : [])] : ['Name', 'Status', 'Owner', 'Last touched by', 'Will action', 'Parent item', 'Sub-item', 'Link']
    const missingSchemaProperties = required
      .filter(name => !(name in properties))
    const partial = hasMore || scope === 'board' && truncatedRelations.length > 0 || missingSchemaProperties.length > 0
    return {
      observedAt: new Date().toISOString(), coverage: partial ? 'partial' as const : 'complete' as const,
      data: { dataSourceId: notionPageId(config.dataSourceId), schema: properties, cards: items,
        ...(work && (work.initiative || work.epic)
          ? { scopedRelationRevisions: Object.fromEntries(items.map(card => [card.id, card.last_edited_time])) } : {}),
        hasMore, truncatedRelations, missingSchemaProperties,
        scope: work ? JSON.stringify(work) : scope === 'check-ins' ? 'configured-data-source; Owner Firstmate; Status In Progress or Waiting For; eligibility census only' : 'configured-data-source-properties; card bodies and related external sources not collected' },
    }
  }, 60_000, 120_000, config ? 'Notion read failed or returned an unsupported response; verify token access and data source' : 'Notion token and dataSourceId are not configured', Date.now, (previous, current) => ({ ...current, cards: retainMissing(previous.cards, current.cards, card => card.id) }))
}
