import type { ReviewerVerdictRef } from '../../shared/reviewPacket'

const ATTACHMENT_LINK_RE = /(?:https?:\/\/[^"\s\\]*?)?\/api\/reconciliation\/attachments\?card_id=[^"&\s\\]*&attachment_id=([\w%.-]+)/g
const REWRITTEN_MEDIA_LINK_RE = /\/api\/tinsnips\/media\/[^/"\s\\]+\/([\w%.-]+)/g

/** Rewrites internal reconciliation attachment URLs in serialized verdicts to TinSnips media routes. */
export function rewriteVerdictAttachmentLinksJson(cardKey: string, payload: string): string {
  return payload.replace(
    ATTACHMENT_LINK_RE,
    (_, id: string) => `/api/tinsnips/media/${encodeURIComponent(cardKey)}/${id}`,
  )
}

/** Canonicalizes both raw and rewritten attachment links so resultVersion hashes identically. */
export function canonicalVerdictForHash(verdict: ReviewerVerdictRef | null): ReviewerVerdictRef | null {
  if (!verdict) return null
  const raw = JSON.stringify(verdict)
  const normalized = raw
    .replace(ATTACHMENT_LINK_RE, (_, id: string) => `/api/tinsnips/media/_/${id}`)
    .replace(REWRITTEN_MEDIA_LINK_RE, (_, id: string) => `/api/tinsnips/media/_/${id}`)
  return normalized === raw ? verdict : (JSON.parse(normalized) as ReviewerVerdictRef)
}
