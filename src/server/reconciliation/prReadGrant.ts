import type { IncomingMessage } from 'node:http'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { getConfigRoot } from '../configRoot'
import { askConfigSchema } from '../ask/routes'
import { verifyCallerGrant } from './callerGrants'

const grantsSchema = z.array(z.object({
  callerId: z.string().min(1),
  callerTokenFile: z.string().refine(isAbsolute),
  ownerLogin: z.string().min(1),
}))

/** Private PR reads (list_prs/get_pr) and honoring the owner-chatgpt MCP
 * caller name use this authority. Re-read configuration and credentials on
 * every call so deletion/rotation revokes even an already connected client.
 * Both credentials are required: an install-token holder must not impersonate
 * a granted caller by forging its ID or the browser's owner header. */
export async function authorizePrReadGrant(req?: IncomingMessage, root = getConfigRoot()): Promise<boolean> {
  const result = await verifyCallerGrant(
    req,
    root,
    raw => grantsSchema.parse((raw.mcp as Record<string, unknown> | undefined)?.prReadGrants ?? []),
    (grant, raw) => {
      const owners = askConfigSchema.parse(raw.ask).ownerLogins
      return owners.includes(grant.ownerLogin)
    },
  )
  return result.ok
}
