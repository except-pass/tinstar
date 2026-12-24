import { z } from 'zod'

const line = z.string().trim().min(1).max(12000)

/** Owner-facing card text. Extra fields from Inspector are ignored. */
export const ownerNoteSchema = z.object({
  asked_for: line,
  got: line,
  not_perfect: line.nullable().optional(),
  question: line,
  more: line,
}).passthrough()
export type OwnerNote = z.infer<typeof ownerNoteSchema>

export function readOwnerNote(value: unknown): OwnerNote | null {
  if (!value || typeof value !== 'object') return null
  const note = 'owner_note' in value ? (value as { owner_note: unknown }).owner_note : value
  const parsed = ownerNoteSchema.safeParse(note)
  if (!parsed.success) return null
  return {
    asked_for: parsed.data.asked_for,
    got: parsed.data.got,
    not_perfect: parsed.data.not_perfect ?? null,
    question: parsed.data.question,
    more: parsed.data.more,
  }
}
