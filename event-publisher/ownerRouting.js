import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export const mateToken = /^[a-zA-Z0-9_-]+$/
export const workflowStateStream = 'TINSTAR_WORKFLOW_STATES'
export const workflowSubjectPrefix = 'tinstar.coordinator.workflow'
export const workflowScanTopic = workflowSubjectPrefix + '.scan'
export const workflowCompletionTopic = /^tinstar\.coordinator\.workflow\.([a-f0-9]{64})\.([1-9]\d*)\.([1-9]\d*)$/

export const workflowBranchTopic = /^tinstar\.coordinator\.workflow\.[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]{64}$/

/** @param {string} value */
export function workflowToken(value) {
  return createHash('sha256').update(value).digest('hex')
}

export class OwnerRoutingConfigurationError extends Error {}

/** @param {unknown} target */
export function normalizeActorTarget(target) {
  if (typeof target !== 'string') return ''
  return target.trim().toLowerCase()
    .replace(/^(?:mate\s*:|first[\s_-]*mate[:\s_-]+)/, '')
    .replace(/[\s_-]+/g, '')
}

export function loadOwnerRouting(path = process.env.TINSTAR_JIRA_OWNER_ROUTING_FILE) {
  if (path === undefined) return undefined
  let config
  try {
    if (!isAbsolute(path)) throw new Error()
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new OwnerRoutingConfigurationError('cannot read the private Jira Owner routing file at an absolute path')
  }
  const { owners, enabledHomes, defaultHome, actors, selfStatusOwners = [] } = config ?? {}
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
  if (!Array.isArray(selfStatusOwners) || new Set(selfStatusOwners).size !== selfStatusOwners.length ||
      selfStatusOwners.some(owner => typeof owner !== 'string' || !Object.hasOwn(owners, owner))) {
    throw new OwnerRoutingConfigurationError('selfStatusOwners must list unique Owner names present in the Owner map')
  }
  if (defaultHome !== undefined && (typeof defaultHome !== 'string' || !destinations.includes(defaultHome))) {
    throw new OwnerRoutingConfigurationError('defaultHome must be an inbox token present in the Owner map')
  }
  /** @type {Record<string, string> | undefined} */
  let actorMap
  if (actors !== undefined) {
    if (!actors || typeof actors !== 'object' || Array.isArray(actors)) {
      throw new OwnerRoutingConfigurationError('actors must map Actor targets to inbox tokens present in the Owner map')
    }
    actorMap = Object.create(null)
    for (const [rawTarget, mate] of Object.entries(actors)) {
      const normalized = normalizeActorTarget(rawTarget)
      if (!rawTarget || rawTarget !== rawTarget.trim() || !normalized ||
          typeof mate !== 'string' || !destinations.includes(mate)) {
        throw new OwnerRoutingConfigurationError('actors must map Actor targets to inbox tokens present in the Owner map')
      }
      if (Object.hasOwn(actorMap, normalized) && actorMap[normalized] !== mate) {
        throw new OwnerRoutingConfigurationError('actors entries that normalize to the same target must agree')
      }
      actorMap[normalized] = mate
    }
  }
  return {
    ...(config.cardNotices ? { cardNotices: config.cardNotices } : {}),
    owners: /** @type {Record<string, string | null>} */ (owners),
    ...(selfStatusOwners.length ? { selfStatusOwners: new Set(/** @type {string[]} */ (selfStatusOwners)) } : {}),
    enabledHomes: new Set(/** @type {string[]} */ (enabledHomes)),
    ...(defaultHome === undefined ? {} : { defaultHome: /** @type {string} */ (defaultHome) }),
    ...(actorMap === undefined ? {} : { actors: actorMap }),
  }
}

/** @param {Record<string, string | null>} owners @param {string | null} owner */
export function ownerDestination(owners, owner) {
  const value = owner?.trim()
  return value && Object.hasOwn(owners, value) ? owners[value] : undefined
}

/**
 * Resolve an Owner value against the configured routing map and optional defaultHome fallback.
 * @param {NonNullable<ReturnType<typeof loadOwnerRouting>>} ownerRouting
 * @param {string | null | undefined} owner
 */
export function resolveOwnerRoute(ownerRouting, owner) {
  const value = typeof owner === 'string' ? owner.trim() : ''
  if (!value) return { route: /** @type {null} */ (null), unrouted: true }
  const mate = ownerDestination(ownerRouting.owners, value)
  if (mate === null) return { route: /** @type {false} */ (false), unrouted: false }
  if (typeof mate === 'string') {
    return { route: ownerRouting.enabledHomes.has(mate) ? mate : undefined, unrouted: false }
  }
  if (ownerRouting.defaultHome !== undefined) {
    return {
      route: ownerRouting.enabledHomes.has(ownerRouting.defaultHome) ? ownerRouting.defaultHome : undefined,
      unrouted: true,
    }
  }
  return { route: /** @type {null} */ (null), unrouted: true }
}
