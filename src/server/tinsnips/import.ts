import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspectorVerdictSchema } from '../inspector/reviewer/types'
import { readLoggedRecommendations } from '../inspector/reviewer/recommendations'
import { packetFromCopy, type CardSource } from './source'
import type { TinsnipsStore } from './store'
import { evidenceItemSchema } from '../../shared/reviewPacket'

/** Preserve the version of the saved input, including when the current card has changed. */
export async function importVerdicts(folder: string, source: CardSource, store: TinsnipsStore) {
  const entries = await readLoggedRecommendations(join(folder, 'results.jsonl'))
  const { targets } = await source.listReviewCards()
  const counts = { current: 0, older: 0, unreadable: 0 }
  for (const entry of entries) {
    const target = targets.find(item => item.key === entry.card_key)
    if (!target || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(target.key)) continue
    try {
      const verdict = inspectorVerdictSchema.parse(entry.verdict)
      const copy = JSON.parse(await readFile(join(folder, 'cards', target.key + '.json'), 'utf8'))
      const saved = packetFromCopy(copy)
      if (verdict.card_key !== target.key || copy.card.id !== target.id || saved.card_key !== target.key)
        throw new Error('Mismatched saved card')
      const current = await source.readPacket(target)
      const sameInput = entry.build_revision === saved.build.revision && entry.review_cycle_id === saved.review_cycle_id
        && verdict.review_cycle_id === saved.review_cycle_id
      const packet_version = sameInput ? saved.packet_version : 'older-' + saved.packet_version
      const opened_evidence = evidenceItemSchema.array().parse(copy.opened_evidence ?? [])
      const previous = store.latestVerdict(target.key)
      if (!previous || Date.parse(previous.logged_at) < Date.parse(verdict.logged_at))
        store.saveVerdict(target.key, { ...verdict, packet_version, opened_evidence })
      if (packet_version === current.packet_version && verdict.review_cycle_id === current.review_cycle_id) counts.current++
      else counts.older++
    } catch { counts.unreadable++ }
  }
  return counts
}
