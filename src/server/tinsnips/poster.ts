import sharp from 'sharp'
import type { TinsnipsMediaDescriptor } from '../../shared/tinsnipsApi'
import { bufferedMedia, type OpenedMedia } from './source'
import type { TinsnipsStore } from './store'

// Jira attachments are immutable. Replacing a picture creates a new attachment ID.
export class Posters {
  private readonly pending = new Map<string, Promise<Buffer>>()

  constructor(private readonly store: TinsnipsStore) {}

  async open(cardId: string, media: TinsnipsMediaDescriptor, load: () => Promise<OpenedMedia>, range?: string): Promise<OpenedMedia> {
    const key = JSON.stringify([cardId, media.media_id, media.size_bytes, media.mime_type])
    const closed = { status: 404, body: null, headers: {}, closedReason: 'Preview unavailable.' }
    if (!media.mime_type.startsWith('image/')) return closed
    const cached = this.store.db.prepare('SELECT bytes FROM posters WHERE version = ?').get(key) as { bytes: Uint8Array } | undefined
    if (cached) return bufferedMedia(Buffer.from(cached.bytes), 'image/jpeg', range)
    try {
      let pending = this.pending.get(key)
      if (!pending) {
        pending = this.resize(load).then(bytes => {
          this.store.db.prepare('INSERT OR REPLACE INTO posters(version, bytes) VALUES (?, ?)').run(key, bytes)
          return bytes
        }).finally(() => this.pending.delete(key))
        this.pending.set(key, pending)
      }
      return bufferedMedia(await pending, 'image/jpeg', range)
    } catch { return closed }
  }

  private async resize(load: () => Promise<OpenedMedia>) {
    const source = await load()
    if (source.status !== 200 || source.closedReason || !source.body) throw new Error('Picture unavailable')
    const image = sharp({ limitInputPixels: 64_000_000 }).rotate()
      .resize(320, 320, { fit: 'inside', withoutEnlargement: true }).jpeg()
    if (Buffer.isBuffer(source.body)) image.end(source.body)
    else {
      // Bound the input buffered by the decoder even if the upstream omits its length.
      let total = 0
      for await (const chunk of source.body as import('node:stream/web').ReadableStream<Uint8Array>) {
        total += chunk.length
        if (total > 32 * 1024 * 1024) throw new Error('Picture too large to preview')
        image.write(chunk)
      }
      image.end()
    }
    return image.toBuffer()
  }
}
