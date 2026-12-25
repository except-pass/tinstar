import { createHash } from 'node:crypto'

export const tendWakeEventType = 'ticket.tend.wake'
export const tendWakeTopicPrefix = 'tinstar.fact.jira.tend'

/**
 * Derive the JetStream subject for a Jira tend wake fact.
 * Uses a distinct prefix from raw ticket facts so webhook subscribers can filter independently.
 * @param {string} subjectId
 */
export function tendWakeTopic(subjectId) {
  return `${tendWakeTopicPrefix}.${Buffer.from(subjectId).toString('base64url')}`
}

/**
 * Derive a deterministic event ID for a tend wake fact.
 * @param {unknown[]} parts
 */
export function tendWakeEventId(parts) {
  return 'event:tend-wake-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

const optionalString = value => typeof value === 'string' ? value : undefined
const nullableString = value => value === null || typeof value === 'string' ? value : undefined

/**
 * Allowlist-extract enriched tend wake fields for tinstar.webhook.v1 forwarding.
 * @param {Record<string, any>} event
 */
export function extractTendWakeWebhookFields(event) {
  const wake = event?.change?.after
  if (!wake || typeof wake !== 'object' || Array.isArray(wake)) return {}
  const fields = {}
  for (const key of ['key', 'url', 'to_status', 'reason', 'detail', 'related_key']) {
    const val = optionalString(wake[key])
    if (val !== undefined) fields[key] = val
  }
  for (const key of ['from_status', 'owner', 'assignee', 'waiting_for_type', 'waiting_for_target_id', 'unblocks_when']) {
    const val = nullableString(wake[key])
    if (val !== undefined) fields[key] = val
  }
  if (wake.parent_epic === null) {
    fields.parent_epic = null
  } else if (wake.parent_epic && typeof wake.parent_epic === 'object' && !Array.isArray(wake.parent_epic)) {
    const parent = {}
    if (typeof wake.parent_epic.key === 'string') parent.key = wake.parent_epic.key
    if (typeof wake.parent_epic.status === 'string') parent.status = wake.parent_epic.status
    if (Object.keys(parent).length) fields.parent_epic = parent
  }
  if (typeof wake.flagged === 'boolean') fields.flagged = wake.flagged
  if (Array.isArray(wake.cards)) {
    fields.cards = wake.cards.filter(card => card && typeof card === 'object' && !Array.isArray(card)).map(card => ({
      ...(typeof card.key === 'string' ? { key: card.key } : {}),
      ...(typeof card.url === 'string' ? { url: card.url } : {}),
      ...(nullableString(card.owner) !== undefined ? { owner: card.owner } : {}),
      ...(nullableString(card.assignee) !== undefined ? { assignee: card.assignee } : {}),
    }))
  }
  return fields
}
