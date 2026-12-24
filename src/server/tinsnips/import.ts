import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspectorVerdictSchema } from '../inspector/reviewer/types'
import { readLoggedRecommendations } from '../inspector/reviewer/recommendations'
import { packetFromCopy } from './source'
import type { TinsnipsStore } from './store'
import { keptVersion, savedInput } from './savedInput'
import { evidenceItemSchema } from '../../shared/reviewPacket'

/** Preserve the version of the saved input, including when the current card has changed. */
export async function importVerdicts(folder: string, store: TinsnipsStore) {
  const entries = await readLoggedRecommendations(join(folder, 'results.jsonl'))
  const counts = { imported: 0, refreshed: 0, unchanged: 0, unreadable: 0 }
  for (const entry of entries) {
    const key = entry.card_key
    if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key)) continue
    try {
      const verdict = inspectorVerdictSchema.parse(entry.verdict)
      const owner_note = entry.verdict && typeof entry.verdict === 'object' && 'owner_note' in entry.verdict
        ? (entry.verdict as { owner_note: unknown }).owner_note : undefined
      const copy = JSON.parse(await readFile(join(folder, 'cards', key + '.json'), 'utf8'))
      const packet = packetFromCopy(copy)
      if (verdict.card_key !== key || typeof copy.card.id !== 'string' || !copy.card.id || packet.card_key !== key)
        throw new Error('Mismatched saved card')
      const sameInput = entry.build_revision === packet.build.revision && entry.review_cycle_id === packet.review_cycle_id
        && verdict.review_cycle_id === packet.review_cycle_id
      const previous = store.latestVerdict(key)
      const kept = sameInput ? keptVersion(previous, verdict.logged_at, packet.packet_version) : null
      const packet_version = kept?.packet_version ?? (sameInput ? packet.packet_version : 'older-' + packet.packet_version)
      const opened_evidence = evidenceItemSchema.array().parse(copy.opened_evidence ?? [])
      // The copy can be newer than the result. Later comments were not part of the check.
      const comments_read = packet.comment_marks?.filter(item => Date.parse(item.at) <= Date.parse(verdict.logged_at))
      // A later result was made on the page itself.
      if (previous && (Date.parse(previous.logged_at) > Date.parse(verdict.logged_at)
        || (previous.logged_at === verdict.logged_at && previous.recommendation.action === 'accept'
          && previous.packet_version !== packet_version))) {
        counts.unchanged++
        continue
      }
      // The same result can have been saved by an earlier program version that named the card version differently.
      const changed = store.saveVerdict(key, { ...verdict, packet_version, comments_read, opened_evidence, saved_card_id: copy.card.id,
        saved_input: sameInput ? savedInput(copy, packet) : null,
        ...(owner_note !== undefined ? { owner_note } : {}), ...kept })
      if (!changed) counts.unchanged++
      else if (previous?.logged_at === verdict.logged_at) counts.refreshed++
      else counts.imported++
    } catch { counts.unreadable++ }
  }
  return counts
}
