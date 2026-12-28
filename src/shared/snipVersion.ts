import { createHash } from 'node:crypto'

export interface SnipVersion {
  card_key: string
  review_cycle_id: string
  packet_version?: string | null
  result_version: string
  text: string
  clip_sha256?: string | null
}

/** Hash the displayed version on the server. Preserve whitespace and Unicode verbatim. */
export function snipVersionId(input: SnipVersion): string {
  const canonical = JSON.stringify({
    card_key: input.card_key,
    clip_sha256: input.clip_sha256 ?? null,
    packet_version: input.packet_version ?? null,
    result_version: input.result_version,
    review_cycle_id: input.review_cycle_id,
    text: input.text,
  })
  return createHash('sha256').update(canonical).digest('hex')
}
