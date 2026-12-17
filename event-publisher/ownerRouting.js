import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export const mateToken = /^[a-zA-Z0-9_-]+$/
export const workflowStateStream = 'TINSTAR_WORKFLOW_STATES'
export const workflowSubjectPrefix = 'tinstar.coordinator.workflow'
export const workflowCompletionTopic = /^tinstar\.coordinator\.workflow\.([a-f0-9]{64})\.([1-9]\d*)\.([1-9]\d*)$/

export const workflowBranchTopic = /^tinstar\.coordinator\.workflow\.[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]{64}$/

/** @param {string} value */
export function workflowToken(value) {
  return createHash('sha256').update(value).digest('hex')
}

export class OwnerRoutingConfigurationError extends Error {}

export function loadOwnerRouting(path = process.env.TINSTAR_JIRA_OWNER_ROUTING_FILE) {
  if (path === undefined) return undefined
  let config
  try {
    if (!isAbsolute(path)) throw new Error()
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new OwnerRoutingConfigurationError('cannot read the private Jira Owner routing file at an absolute path')
  }
  const { owners, enabledHomes } = config ?? {}
  if (!owners || typeof owners !== 'object' || Array.isArray(owners) ||
      Object.entries(owners).some(([owner, mate]) => !owner || owner !== owner.trim() ||
        (mate !== null && (typeof mate !== 'string' || !mateToken.test(mate))))) {
    throw new OwnerRoutingConfigurationError('Owner routes must map exact option values to inbox tokens or null')
  }
  /** @type {(string | null)[]} */
  const destinations = Object.values(owners)
  if (!destinations.includes('main') || !destinations.includes(null)) {
    throw new OwnerRoutingConfigurationError('Owner routes must include main and an explicit null entry')
  }
  if (!Array.isArray(enabledHomes) || new Set(enabledHomes).size !== enabledHomes.length ||
      enabledHomes.some(mate => typeof mate !== 'string' || !destinations.includes(mate))) {
    throw new OwnerRoutingConfigurationError('enabledHomes must list unique inbox tokens present in the Owner map')
  }
  return { owners: /** @type {Record<string, string | null>} */ (owners), enabledHomes: new Set(/** @type {string[]} */ (enabledHomes)) }
}

/** @param {Record<string, string | null>} owners @param {string | null} owner */
export function ownerDestination(owners, owner) {
  const value = owner?.trim()
  return value && Object.hasOwn(owners, value) ? owners[value] : undefined
}
