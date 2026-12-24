import { join } from 'node:path'
import { reviewerVerdictCurrency, type ReviewPacket } from '../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import type { InspectorCardTarget } from '../../inspector/reader'
import { resolveCardTarget, reviewedPacket } from '../queue'
import type { CardSource } from '../source'
import type { TinsnipsStore } from '../store'
import { readMoments } from './moments'
import { ChapterService, fetchThrough, type ChapterServiceOptions } from './service'
import type { ChapterVerdict } from './types'
import { preparedClip } from '../prepared'

const listMedia = async (source: CardSource, target: InspectorCardTarget): Promise<TinsnipsMediaDescriptor[]> =>
  source.playbackMedia ? source.playbackMedia(target) : await source.listMedia?.(target, await source.readPacket(target)) ?? []

/**
 * Makes the clips of live cards in the background, one card at a time.
 * Moments come from <root>/tinsnips/moments.json, clips go to <root>/tinsnips/chapters.
 */
export class LiveClips {
  readonly service: ChapterService
  private readonly waiting = new Map<string, ReviewPacket | undefined>()
  private work: Promise<void> = Promise.resolve()

  constructor(
    private readonly source: CardSource,
    private readonly store: TinsnipsStore,
    private readonly root: string,
    options: Omit<ChapterServiceOptions, 'dir'> = {},
  ) {
    this.service = new ChapterService({ ...options, dir: join(root, 'tinsnips', 'chapters') })
  }

  /** Call after a new verdict. Unchanged clips are kept. Resolves when the queue is empty again. */
  request(cardKey: string, startupPacket?: ReviewPacket): Promise<void> {
    if (!this.waiting.has(cardKey)) {
      this.waiting.set(cardKey, startupPacket)
      this.work = this.work.then(async () => {
        const packet = this.waiting.get(cardKey)
        this.waiting.delete(cardKey)
        await this.make(cardKey, packet).catch(error => console.error('Clips were not made for', cardKey, error instanceof Error ? error.message : error))
      })
    } else if (this.waiting.get(cardKey)) this.waiting.set(cardKey, startupPacket)
    return this.work
  }

  private async make(cardKey: string, startupPacket?: ReviewPacket) {
    const target = await resolveCardTarget(this.source, cardKey)
    if (!target || !this.source.openMedia) return
    const raw = startupPacket ?? await this.source.readPacket(target)
    const saved = this.store.latestVerdict(cardKey, target.id)
    const verdict = saved && reviewerVerdictCurrency(raw, saved) === 'current' ? saved : null
    if (!verdict) return
    if (preparedClip(cardKey, verdict.logged_at, this.root)) return
    const media = await listMedia(this.source, target)
    if (startupPacket && this.service.madeFor(cardKey, raw.packet_version, verdict.logged_at, media)) return
    const incoming = join(this.root, 'tinsnips', 'chapters', 'incoming')
    await this.service.make({
      packet: reviewedPacket(raw, verdict),
      verdict: { verdict: verdict as unknown as ChapterVerdict['verdict'], packet_version: verdict.packet_version },
      media,
      moments: readMoments(join(this.root, 'tinsnips', 'moments.json'))[cardKey],
    }, fetchThrough(id => this.source.openMedia!(target, id), incoming))
  }
}
