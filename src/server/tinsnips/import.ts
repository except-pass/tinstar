import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspectorVerdictSchema } from '../inspector/reviewer/types'
import { readLoggedRecommendations } from '../inspector/reviewer/recommendations'
import { packetFromCopy } from './source'
import type { TinsnipsStore } from './store'
import { evidenceItemSchema } from '../../shared/reviewPacket'

/** Preserve the version of the saved input, including when the current card has changed. */
export async function importVerdicts(folder: string, store: TinsnipsStore, saved?: (cardKey: string) => void) {
  const entries = await readLoggedRecommendations(join(folder, 'results.jsonl'))
  const counts = { imported: 0, unchanged: 0, unreadable: 0 }
  for (const entry of entries) {
    const key = entry.card_key
    if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key)) continue
    try {
      const verdict = inspectorVerdictSchema.parse(entry.verdict)
      const copy = JSON.parse(await readFile(join(folder, 'cards', key + '.json'), 'utf8'))
      const packet = packetFromCopy(copy)
      if (verdict.card_key !== key || typeof copy.card.id !== 'string' || !copy.card.id || packet.card_key !== key)
        throw new Error('Mismatched saved card')
      const sameInput = entry.build_revision === packet.build.revision && entry.review_cycle_id === packet.review_cycle_id
        && verdict.review_cycle_id === packet.review_cycle_id
      const packet_version = sameInput ? packet.packet_version : 'older-' + packet.packet_version
      const opened_evidence = evidenceItemSchema.array().parse(copy.opened_evidence ?? [])
      const previous = store.latestVerdict(key)
      if (previous && Date.parse(previous.logged_at) >= Date.parse(verdict.logged_at)) {
        counts.unchanged++
        continue
      }
      store.saveVerdict(key, { ...verdict, packet_version, opened_evidence, saved_card_id: copy.card.id })
      counts.imported++
      saved?.(key)
    } catch { counts.unreadable++ }
  }
  return counts
}
