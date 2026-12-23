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
