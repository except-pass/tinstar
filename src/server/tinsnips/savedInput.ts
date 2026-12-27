import { createHash } from 'node:crypto'
import { z } from 'zod'
import { commentMarkSchema, type CommentMark, type ReviewPacket, type ReviewerVerdictRef } from '../../shared/reviewPacket'
import { jiraWorkReadback } from '../reconciliation/workReadback'
import type { InspectorCardTarget } from '../inspector/reader'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'

type CardText = { name?: string | null; description?: string | null; status?: string | null }
type CardFile = { id: string; filename: string; size: number }

export const textHash = (card: CardText) => createHash('sha256')
  .update(JSON.stringify([card.name, card.description, card.status].map(text => (text ?? '').trim()))).digest('hex')
const fileList = (files: CardFile[]) => files.filter(file => !/^tinstar-contract-[a-f0-9-]+\.json$/i.test(file.filename))
  .map(file => JSON.stringify([file.id, file.filename, file.size])).sort()

const savedInputSchema = z.object({
  version: z.string(), text: z.string(), files: z.array(z.string()), comments: z.array(commentMarkSchema),
  build: z.string(), contract: z.string().nullable(),
})

/** What Inspector read for an imported result. Null when the saved copy was not complete enough to compare it later. */
export function savedInput(copy: { card: CardText; attachments?: CardFile[] | null }, packet: ReviewPacket) {
  if (packet.read_failed || !copy.attachments || !packet.comment_marks) return null
  return { version: packet.packet_version, text: textHash(copy.card), files: fileList(copy.attachments), comments: packet.comment_marks,
    build: packet.build.revision, contract: packet.contract_version }
}

/** A new import of the same saved copy keeps the version that the result got on this server. */
export function keptVersion(previous: ReviewerVerdictRef | null, logged_at: string, version: string) {
  const saved = savedInputSchema.safeParse(previous?.saved_input)
  return previous?.logged_at === logged_at && saved.success && saved.data.version === version
    ? { packet_version: previous.packet_version, review_cycle_id: previous.review_cycle_id } : null
}

const upTo = (comments: CommentMark[], at: number) =>
  comments.filter(comment => Date.parse(comment.at) <= at).map(comment => comment.id + ' ' + comment.hash).sort().join()

export const textVersion = (packet: ReviewPacket) =>
  typeof packet.text_version === 'string' ? packet.text_version : packet.card_title

export function textChanged(packet: ReviewPacket, verdict: ReviewerVerdictRef | null) {
  const expected = verdict?.text_version ?? savedInputSchema.safeParse(verdict?.saved_input).data?.text
  return typeof expected === 'string' && expected !== textVersion(packet)
}

const refused = new WeakMap<TinsnipsStore, Map<string, string>>()

/**
 * An imported result carries the version of the copy that Inspector read. This server reads more of the same
 * card, such as text files and the status history, and so gives it another version and another round name.
 * When nothing on the card changed since that copy, the result gets the names that this server uses.
 * Returns the result as it is stored afterwards. It stays outdated when anything differs or cannot be read.
 */
export async function matchSavedInput(source: CardSource, store: TinsnipsStore, target: InspectorCardTarget,
  packet: ReviewPacket, verdict: ReviewerVerdictRef | null): Promise<ReviewerVerdictRef | null> {
  const jira = source.kind === 'live' ? source.jiraTarget : undefined
  if (!jira || !verdict || (verdict.packet_version === packet.packet_version && verdict.review_cycle_id === packet.review_cycle_id)) return verdict
  const saved = savedInputSchema.safeParse(verdict.saved_input)
  if (!saved.success) return verdict
  const { text, files, comments, build, contract } = saved.data
  const at = Date.parse(verdict.logged_at)
  const notes = packet.coverage_notes as { comments_complete?: boolean; attachments_status?: string } | undefined
  if (!notes?.comments_complete || notes.attachments_status !== 'available'
    || packet.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status !== 'available')) return verdict
  // A card that did change is compared once, not on every load of the queue.
  const compared = JSON.stringify([packet.packet_version, packet.review_cycle_id, verdict.logged_at, saved.data.version, textVersion(packet), upTo(packet.comment_marks ?? [], at)])
  const known = refused.get(store) ?? new Map<string, string>()
  refused.set(store, known)
  if (known.get(target.key) === compared) return verdict
  const same = packet.build.revision === build && packet.contract_version === contract
    && upTo(packet.comment_marks ?? [], at) === upTo(comments, at)
  try {
    const [read, list, history] = same
      ? await Promise.all([jira.get(target.id, false), jira.listAttachments(target.id), jira.statusHistory(target.id)]) : []
    if (same && (read?.outcome !== 'available' || !read.card || !list || !history)) return verdict
    const entry = history?.changes.filter(change => change.field === 'status' && change.to === 'Ready for Review').at(-1)
    // The status change that opened this round names it. A round that opened after the result needs a new one.
    if (same && textHash(jiraWorkReadback(read!.card!)) === text && fileList(list!).join() === files.join()
      && entry && entry.occurredAt !== null && entry.occurredAt <= at && packet.review_cycle_id.endsWith('-' + entry.entryId)) {
      store.renameVerdict(target.key, verdict.logged_at, packet.review_cycle_id, packet.packet_version)
      store.syncRenamedIntakeVerdict(target.key, verdict.logged_at, packet)
      return { ...verdict, packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id }
    }
  } catch { return verdict }
  known.set(target.key, compared)
  return verdict
}
