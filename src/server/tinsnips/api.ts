import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ZodError } from 'zod'
import { ok, fail } from '../api/envelope'
import { tinsnipsCardAnswerSchema, tinsnipsQueueQuerySchema } from '../../shared/tinsnipsApi'
import { authorizeTinsnipsOwner, hasUiHandshake, originAllowed, tinsnipsHeaders } from './identity'
import { TinsnipsNotFoundError, TinsnipsReadError } from './errors'
import { buildCardAnswer, resolveCardTarget } from './queue'
import type { CardSource } from './source'
import { SnapshotKeeper } from './snapshot'
import type { TinsnipsStore } from './store'
import { loadTinsnipsConfig } from './config'
import { mediaResponseHeaders } from './mediaHeaders'

const BASE = '/api/tinsnips'

async function writeBody(
  req: IncomingMessage,
  res: ServerResponse,
  body: ReadableStream<Uint8Array> | Buffer,
): Promise<void> {
  if (Buffer.isBuffer(body)) {
    if (!res.write(body)) await once(res, 'drain')
    res.end()
    return
  }
  const reader = body.getReader()
  const abort = () => { void reader.cancel().catch(() => {}) }
  req.on('close', abort)
  try {
    for (;;) {
      if (req.destroyed || res.writableEnded) break
      const { done, value } = await reader.read()
      if (done) break
      if (!res.write(Buffer.from(value))) await once(res, 'drain')
    }
  } finally {
    req.off('close', abort)
    await reader.cancel().catch(() => {})
  }
  if (!res.writableEnded) res.end()
}

export class TinsnipsApi {
  private readonly snapshots: SnapshotKeeper

  constructor(
    private readonly liveSource: CardSource,
    private readonly isolatedSource: CardSource,
    private readonly store: TinsnipsStore,
    private readonly root?: string,
  ) {
    this.snapshots = new SnapshotKeeper(store, async () => (await loadTinsnipsConfig(this.root)).liveActions)
  }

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
    const mediaMatch = url.pathname.match(/^\/api\/tinsnips\/media\/([^/]+)\/([^/]+)$/)
    const mediaRead = Boolean(mediaMatch) && (req.method === 'GET' || req.method === 'HEAD')
    if (!mediaRead && !hasUiHandshake(req)) return fail(res, 'FORBIDDEN', 'UI handshake required', { headers })

    const config = await loadTinsnipsConfig(this.root)
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === `${BASE}/queue`) {
        const query = tinsnipsQueueQuerySchema.parse({
          scope: url.searchParams.get('scope') ?? 'live',
          search: url.searchParams.get('search') ?? undefined,
          filter: url.searchParams.get('filter') ?? 'all',
        })
        const snapshot = await this.snapshots.queue(this.sourceFor(query.scope))
        const search = query.search?.trim().toLowerCase()
        const cards = snapshot.answer.cards.filter(card => {
          if (query.filter !== 'all' && card.bucket !== query.filter) return false
          if (!search) return true
          return `${card.card_key} ${card.card_title}`.toLowerCase().includes(search)
        })
        if (req.method === 'HEAD') {
          res.writeHead(200, { ...headers, 'Content-Type': 'application/json' })
          res.end()
          return true
        }
        return ok(res, {
          ...snapshot.answer,
          cards,
          counts: snapshot.answer.counts,
        }, { headers })
      }

      if (mediaRead && mediaMatch) {
        const scope = (url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live') as 'live' | 'isolated'
        const source = this.sourceFor(scope)
        const cardKey = decodeURIComponent(mediaMatch[1]!)
        const mediaId = decodeURIComponent(mediaMatch[2]!)
        const target = await resolveCardTarget(source, cardKey)
        if (!target || !source.openMedia) return fail(res, 'NOT_FOUND', 'Media is not available', { headers })
        const packet = this.snapshots.packet(scope, target.key) ?? await source.readPacket(target)
        const descriptors = source.listMedia ? await source.listMedia(target, packet) : []
        const descriptor = descriptors.find(item => item.media_id === mediaId)
        if (descriptor && (descriptor.access !== 'available' || !descriptor.current)) {
          return fail(res, 'FORBIDDEN', descriptor.access_reason ?? 'This source cannot be opened', { headers })
        }
        const abort = new AbortController()
        const onClose = () => abort.abort()
        req.on('close', onClose)
        try {
          const opened = await source.openMedia(
            target,
            mediaId,
            typeof req.headers.range === 'string' ? req.headers.range : undefined,
            abort.signal,
          )
          if (opened.closedReason || !opened.body) {
            return fail(res, opened.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', opened.closedReason ?? 'This source cannot be opened', { headers, status: opened.status === 416 ? 416 : undefined })
          }
          const mediaHeaders = {
            ...headers,
            ...opened.headers,
            ...mediaResponseHeaders(opened.headers['Content-Type'] ?? descriptor?.mime_type, descriptor?.filename ?? mediaId),
          }
          res.writeHead(opened.status, mediaHeaders)
          if (req.method === 'HEAD') {
            if (!Buffer.isBuffer(opened.body)) await opened.body.cancel().catch(() => {})
            res.end()
            return true
          }
          await writeBody(req, res, opened.body)
          return true
        } finally {
          req.off('close', onClose)
        }
      }

      const cardMatch = url.pathname.match(/^\/api\/tinsnips\/card\/([^/]+)$/)
      if ((req.method === 'GET' || req.method === 'HEAD') && cardMatch) {
        const scope = (url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live') as 'live' | 'isolated'
        const source = this.sourceFor(scope)
        let snapshotId = this.snapshots.latestId(scope)
        if (!snapshotId || !this.store.snapshot(snapshotId)) {
          snapshotId = (await this.snapshots.queue(source)).answer.snapshot_id
        }
        const cardKey = decodeURIComponent(cardMatch[1]!)
        const card = tinsnipsCardAnswerSchema.parse(await buildCardAnswer({
          source,
          store: this.store,
          liveActions: config.liveActions,
          cardKey,
          snapshotId,
          packet: this.snapshots.packet(scope, cardKey),
        }))
        if (req.method === 'HEAD') {
          res.writeHead(200, { ...headers, 'Content-Type': 'application/json' })
          res.end()
          return true
        }
        return ok(res, card, { headers })
      }

      return fail(res, 'NOT_FOUND', 'Unknown TinSnips route', { headers })
    } catch (error) {
      if (error instanceof ZodError) {
        return fail(res, 'BAD_REQUEST', 'The request is not valid', { headers })
      }
      if (error instanceof TinsnipsNotFoundError) {
        return fail(res, 'NOT_FOUND', error.message, { headers })
      }
      if (error instanceof TinsnipsReadError) {
        return fail(res, 'BACKEND_UNAVAILABLE', error.message, { headers })
      }
      return fail(res, 'BACKEND_UNAVAILABLE', 'The card could not be read.', { headers })
    }
  }
}
