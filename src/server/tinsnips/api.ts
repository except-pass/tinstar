import type { IncomingMessage, ServerResponse } from 'node:http'
import { ok, fail } from '../api/envelope'
import { tinsnipsCardAnswerSchema, tinsnipsQueueQuerySchema } from '../../shared/tinsnipsApi'
import { authorizeTinsnipsOwner, hasUiHandshake, originAllowed, tinsnipsHeaders } from './identity'
import { buildCardAnswer, buildQueueAnswer } from './queue'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'
import { loadTinsnipsConfig } from './config'

const BASE = '/api/tinsnips'

export class TinsnipsApi {
  constructor(
    private readonly liveSource: CardSource,
    private readonly isolatedSource: CardSource,
    private readonly store: TinsnipsStore,
    private readonly root?: string,
  ) {}

  private sourceFor(scope: 'live' | 'isolated'): CardSource {
    return scope === 'isolated' ? this.isolatedSource : this.liveSource
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://local')
    if (!url.pathname.startsWith(`${BASE}/`) && url.pathname !== BASE) return false
    const headers = tinsnipsHeaders(req)
    if (!originAllowed(req)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return true }
    const owner = await authorizeTinsnipsOwner(req, this.root)
    if (!owner) return fail(res, 'FORBIDDEN', 'Authorized tailnet owner required for TinSnips', { headers })
    if (!hasUiHandshake(req)) return fail(res, 'FORBIDDEN', 'UI handshake required', { headers })

    const config = await loadTinsnipsConfig(this.root)
    try {
      if (req.method === 'GET' && url.pathname === `${BASE}/queue`) {
        const query = tinsnipsQueueQuerySchema.parse({
          scope: url.searchParams.get('scope') ?? 'live',
          search: url.searchParams.get('search') ?? undefined,
          filter: url.searchParams.get('filter') ?? 'all',
        })
        const queue = await buildQueueAnswer({
          source: this.sourceFor(query.scope),
          store: this.store,
          liveActions: config.liveActions,
        })
        const search = query.search?.trim().toLowerCase()
        const cards = queue.cards.filter(card => {
          if (query.filter !== 'all' && card.bucket !== query.filter) return false
          if (!search) return true
          return `${card.card_key} ${card.card_title}`.toLowerCase().includes(search)
        })
        return ok(res, {
          ...queue,
          cards,
          counts: queue.counts,
        }, { headers })
      }

      const mediaMatch = url.pathname.match(/^\/api\/tinsnips\/media\/([^/]+)\/([^/]+)$/)
      if (req.method === 'GET' && mediaMatch) {
        const scope = (url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live') as 'live' | 'isolated'
        const source = this.sourceFor(scope)
        const cardKey = decodeURIComponent(mediaMatch[1]!)
        const mediaId = decodeURIComponent(mediaMatch[2]!)
        const listed = await source.listReviewCards()
        const target = listed.targets.find(item => item.key === cardKey)
        if (!target || !source.openMedia) return fail(res, 'NOT_FOUND', 'Media is not available', { headers })
        const packet = await source.readPacket(target)
        const descriptors = source.listMedia ? await source.listMedia(target, packet) : []
        const descriptor = descriptors.find(item => item.media_id === mediaId)
        if (descriptor && (descriptor.access !== 'available' || !descriptor.current)) {
          return fail(res, 'FORBIDDEN', descriptor.access_reason ?? 'This source cannot be opened', { headers })
        }
        const opened = await source.openMedia(target, mediaId, typeof req.headers.range === 'string' ? req.headers.range : undefined)
        if (opened.closedReason || !opened.body) {
          return fail(res, opened.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', opened.closedReason ?? 'This source cannot be opened', { headers, status: opened.status === 416 ? 416 : undefined })
        }
        const mediaHeaders = {
          ...headers,
          ...opened.headers,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        }
        res.writeHead(opened.status, mediaHeaders)
        if (Buffer.isBuffer(opened.body)) {
          res.end(opened.body)
        } else {
          const reader = opened.body.getReader()
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              res.write(Buffer.from(value))
            }
          } finally {
            await reader.cancel().catch(() => {})
          }
          res.end()
        }
        return true
      }

      const cardMatch = url.pathname.match(/^\/api\/tinsnips\/card\/([^/]+)$/)
      if (req.method === 'GET' && cardMatch) {
        const scope = (url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live') as 'live' | 'isolated'
        const source = this.sourceFor(scope)
        const queue = await buildQueueAnswer({ source, store: this.store, liveActions: config.liveActions })
        const card = tinsnipsCardAnswerSchema.parse(await buildCardAnswer({
          source,
          store: this.store,
          liveActions: config.liveActions,
          cardKey: decodeURIComponent(cardMatch[1]!),
          snapshotId: queue.snapshot_id,
        }))
        return ok(res, card, { headers })
      }

      return fail(res, 'NOT_FOUND', 'Unknown TinSnips route', { headers })
    } catch (error) {
      return fail(res, 'BAD_REQUEST', error instanceof Error ? error.message : 'TinSnips request failed', { headers })
    }
  }
}
