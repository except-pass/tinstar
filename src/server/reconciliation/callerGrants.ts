import type { IncomingMessage } from 'node:http'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { getConfigRoot } from '../configRoot'
import { privateCredential } from './credentials'
import { secretEquals } from './sessions'

export const callerGrantBaseSchema = z.object({
  callerId: z.string().min(1),
  callerTokenFile: z.string().refine(isAbsolute),
})

export const eventerCallerKindSchema = z.enum([
  'mate',
  'worker',
  'operator',
  'owner_session',
  'bot',
  'cli',
  'system',
])
export type EventerCallerKind = z.infer<typeof eventerCallerKindSchema>

export const eventerCallerGrantsSchema = z.array(callerGrantBaseSchema.extend({
  kind: eventerCallerKindSchema.optional(),
  mate: z.string().min(1).optional(),
  home: z.string().refine(isAbsolute).optional(),
}))
export type EventerCallerGrant = z.infer<typeof eventerCallerGrantsSchema>[number]

export interface VerifiedCallerGrant<T extends { callerId: string; callerTokenFile: string }> {
  grant: T
}

export type CallerGrantVerification<T extends { callerId: string; callerTokenFile: string }> =
  | { ok: true; grant: T }
  | { ok: false; reason: 'no_request' | 'missing_install_token' | 'bad_install_token' | 'missing_caller_headers' | 'config_unavailable' | 'no_matching_grant' | 'credential_invalid' }

/**
 * Shared Option A per-caller token file verification used by both PR read
 * grants and Eventer caller identity checks. Re-reads config.json and the
 * owner-only token file on every call so key rotation/revocation takes effect
 * immediately without restarting the server.
 */
export async function verifyCallerGrant<T extends { callerId: string; callerTokenFile: string }>(
  req: IncomingMessage | undefined,
  root: string,
  selectGrants: (rawConfig: Record<string, unknown>) => readonly T[],
  extraFilter?: (grant: T, rawConfig: Record<string, unknown>) => boolean,
): Promise<CallerGrantVerification<T>> {
  if (!req) return { ok: false, reason: 'no_request' }
  let installation: string
  try {
    installation = privateCredential(join(root, 'mcp-token'))
  } catch {
    return { ok: false, reason: 'missing_install_token' }
  }
  if (!installation || !secretEquals(String(req.headers.authorization ?? ''), `Bearer ${installation}`)) {
    return { ok: false, reason: 'bad_install_token' }
  }
  const callerId = req.headers['x-tinstar-caller']
  const proof = req.headers['x-tinstar-caller-authorization']
  if (typeof callerId !== 'string' || typeof proof !== 'string') {
    return { ok: false, reason: 'missing_caller_headers' }
  }
  let raw: Record<string, unknown>
  let grants: readonly T[]
  try {
    raw = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as Record<string, unknown>
    grants = selectGrants(raw)
  } catch {
    return { ok: false, reason: 'config_unavailable' }
  }
  let sawMatchingGrant = false
  let sawCredentialFailure = false
  for (const grant of grants) {
    if (grant.callerId !== callerId) continue
    if (extraFilter && !extraFilter(grant, raw)) continue
    sawMatchingGrant = true
    try {
      const credential = privateCredential(grant.callerTokenFile, true)
      if (!secretEquals(credential, installation) && secretEquals(proof, `Bearer ${credential}`)) {
        return { ok: true, grant }
      }
      sawCredentialFailure = true
    } catch {
      sawCredentialFailure = true
    }
  }
  return { ok: false, reason: sawCredentialFailure ? 'credential_invalid' : sawMatchingGrant ? 'credential_invalid' : 'no_matching_grant' }
}

export interface EventerCallerIdentity {
  id: string
  kind: EventerCallerKind
  verification: 'proven' | 'declared'
  mate?: string
  home?: string
  failureReason?: string
}

/**
 * Resolves the Eventer caller identity for an HTTP/MCP request without ever
 * leaking key values or file contents in messages or errors.
 */
export async function resolveEventerCaller(
  req: IncomingMessage | undefined,
  actor: string,
  options: { root?: string; mateLabels?: readonly string[]; operatorLabels?: readonly string[] } = {},
): Promise<EventerCallerIdentity> {
  const root = options.root ?? getConfigRoot()
  const fallbackKind: EventerCallerKind = options.mateLabels?.includes(actor)
    ? 'mate'
    : options.operatorLabels?.includes(actor)
      ? 'operator'
      : 'operator'

  const verified = await verifyCallerGrant(
    req,
    root,
    raw => eventerCallerGrantsSchema.parse((raw.mcp as Record<string, unknown> | undefined)?.callerGrants ?? []),
  )
  if (verified.ok) {
    const { grant } = verified
    const kind: EventerCallerKind = grant.kind ?? (grant.mate || grant.home ? 'mate' : 'operator')
    return {
      id: grant.callerId,
      kind,
      verification: 'proven',
      mate: grant.mate ?? (kind === 'mate' ? grant.callerId : undefined),
      home: grant.home,
    }
  }

  let failureReason: string
  switch (verified.reason) {
    case 'missing_caller_headers':
      failureReason = 'Caller identity is not proven: missing X-Tinstar-Caller or X-Tinstar-Caller-Authorization header. Configure mcp.callerGrants with a callerTokenFile and send the caller Bearer header.'
      break
    case 'no_matching_grant':
      failureReason = `Caller identity for "${actor}" is not proven: no matching grant in mcp.callerGrants in config.json. Add a callerId and owner-only callerTokenFile entry.`
      break
    case 'credential_invalid':
      failureReason = `Caller identity for "${actor}" could not be verified: ensure the configured callerTokenFile exists, has owner-only (0600) permissions, contains a valid Bearer token distinct from mcp-token, and matches X-Tinstar-Caller-Authorization.`
      break
    case 'config_unavailable':
      failureReason = 'Caller identity is not proven: config.json could not be read or has invalid mcp.callerGrants.'
      break
    default:
      failureReason = 'Caller identity is not proven: valid installation token and caller grant authorization are required.'
  }

  return {
    id: actor,
    kind: fallbackKind,
    verification: 'declared',
    failureReason,
  }
}
