import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { getConfigRoot } from '../configRoot'
import { askConfigSchema } from '../ask/routes'

export const TINSNIPS_OWNER_PATH = 'tinsnips-owner' as const

const remoteSourceSchema = z.object({
  address: z.string().trim().url(),
  tokenFile: z.string().trim().min(1),
  callerName: z.string().trim().min(1).max(128),
})

// The name is written into Jira notes, so it cannot contain the signs that end the actor's name there.
const testIdentitySchema = z.object({
  name: z.string().trim().regex(/^[\w .-]{1,64}$/),
  cards: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/)).min(1),
})
export type TestIdentity = z.infer<typeof testIdentitySchema>

export const tinsnipsConfigSchema = z.object({
  liveActions: z.boolean().default(false),
  source: z.enum(['jira', 'remote', 'isolated']).default('jira'),
  remote: remoteSourceSchema.optional().catch(undefined),
  no_write_hosts: z.array(z.string()).catch([]),
  test_identity: testIdentitySchema.optional().catch(undefined),
}).passthrough()
export type TinsnipsConfig = z.infer<typeof tinsnipsConfigSchema>

export interface LoadedTinsnipsConfig {
  liveActions: boolean
  source: TinsnipsConfig['source']
  remote: z.infer<typeof remoteSourceSchema> | null
  ownerLogins: string[]
  /** Computers that may read, but never decide. */
  noWriteHosts: string[]
  /** Only the test copy (pilot.ts) uses it. */
  testIdentity: TestIdentity | null
}

function parseLoadedConfig(raw: Record<string, unknown>): LoadedTinsnipsConfig {
  const parsed = tinsnipsConfigSchema.parse(raw.tinsnips ?? {})
  let ownerLogins: string[] = []
  try {
    ownerLogins = askConfigSchema.pick({ ownerLogins: true }).parse(raw.ask).ownerLogins
  } catch {
    ownerLogins = []
  }
  return {
    liveActions: parsed.liveActions === true,
    source: parsed.source,
    remote: parsed.remote ?? null,
    ownerLogins,
    noWriteHosts: parsed.no_write_hosts,
    testIdentity: parsed.test_identity ?? null,
  }
}

export function loadTinsnipsConfigSync(root = getConfigRoot()): LoadedTinsnipsConfig {
  try {
    return parseLoadedConfig(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')) as Record<string, unknown>)
  } catch {
    return parseLoadedConfig({})
  }
}

export async function loadTinsnipsConfig(root = getConfigRoot()): Promise<LoadedTinsnipsConfig> {
  try {
    return parseLoadedConfig(JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as Record<string, unknown>)
  } catch {
    return parseLoadedConfig({})
  }
}

export function releasedResults(root = getConfigRoot()): Record<string, string> {
  try {
    return z.record(z.string()).parse(JSON.parse(readFileSync(join(root, 'released.json'), 'utf8')))
  } catch {
    return {}
  }
}
