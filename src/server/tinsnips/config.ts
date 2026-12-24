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

export const tinsnipsConfigSchema = z.object({
  liveActions: z.boolean().default(false),
  source: z.enum(['jira', 'remote', 'isolated']).default('jira'),
  remote: remoteSourceSchema.optional().catch(undefined),
}).passthrough()
export type TinsnipsConfig = z.infer<typeof tinsnipsConfigSchema>

export interface LoadedTinsnipsConfig {
  liveActions: boolean
  source: TinsnipsConfig['source']
  remote: z.infer<typeof remoteSourceSchema> | null
  ownerLogins: string[]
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
