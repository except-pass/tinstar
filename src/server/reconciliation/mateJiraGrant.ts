import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { privateCredential } from './credentials'
import { secretEquals } from './sessions'

const grants = z.record(z.unknown())

/** Bind restricted Jira access to a server-configured identity. A missing
 * credential file revokes that mate's access without affecting other mates. */
export async function mateJiraCaller(root: string, authorization: string): Promise<string | undefined> {
  if (!/^Bearer [^\s]{32,}$/.test(authorization)) return
  let configured
  try {
    const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
    configured = grants.parse(config.mcp?.mateJiraGrants ?? {})
  } catch { return }
  let caller: string | undefined
  for (const [id, path] of Object.entries(configured)) {
    if (typeof path !== 'string' || !isAbsolute(path) || !/^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,99}$/.test(id)) continue
    let token: string
    try { token = privateCredential(path, true) }
    catch { continue }
    if (!secretEquals(authorization, `Bearer ${token}`)) continue
    // Reusing a credential would make its Jira attribution ambiguous.
    if (caller !== undefined) return
    caller = id
  }
  return caller
}
