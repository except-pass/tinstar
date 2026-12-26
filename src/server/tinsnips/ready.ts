import { readOwnerNote, type OwnerNote } from '../../shared/ownerNote'
import type { ReviewerVerdictRef } from '../../shared/reviewPacket'

/** Release timestamps apply only to live cards. Isolated samples can be ready without an owner note. */
export function releasedNote(
  cardKey: string,
  verdict: ReviewerVerdictRef | null,
  released: Record<string, string> | undefined,
  live = true,
): OwnerNote | null {
  if (!verdict) return null
  if (live && released?.[cardKey] !== verdict.logged_at) return null
  return readOwnerNote(verdict)
}

export function cardReady(
  cardKey: string,
  verdict: ReviewerVerdictRef | null,
  released: Record<string, string> | undefined,
  live = true,
  intake = false,
): boolean {
  if (!live) return true
  if (intake && verdict) return true
  return releasedNote(cardKey, verdict, released, live) !== null
}
