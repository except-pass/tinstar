import { readOwnerNote, type OwnerNote } from '../../shared/ownerNote'
import type { ReviewerVerdictRef } from '../../shared/reviewPacket'

/** Live cards need owner text and a matching release time. Isolated records only need a saved result. */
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
): boolean {
  if (!live) return true
  return releasedNote(cardKey, verdict, released, live) !== null
}
