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
  if (Array.isArray(wake.matched_dependents)) {
    fields.matched_dependents = wake.matched_dependents
      .filter(item => item && typeof item === 'object' && !Array.isArray(item))
      .map(item => ({
        ...(typeof item.key === 'string' ? { key: item.key } : {}),
        ...(typeof item.status === 'string' ? { status: item.status } : {}),
        ...(item.owner === null || typeof item.owner === 'string' ? { owner: item.owner } : {}),
        ...(item.waiting_for_type === null || typeof item.waiting_for_type === 'string' ? { waiting_for_type: item.waiting_for_type } : {}),
        ...(item.waiting_for_target_id === null || typeof item.waiting_for_target_id === 'string' ? { waiting_for_target_id: item.waiting_for_target_id } : {}),
        ...(item.unblocks_when === null || typeof item.unblocks_when === 'string' ? { unblocks_when: item.unblocks_when } : {}),
        ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
      }))
  }
  return fields
}
