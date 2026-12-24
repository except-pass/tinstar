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
  live_action_cards: z.array(z.string().trim().min(1)).default([]),
  source: z.enum(['jira', 'remote', 'isolated']).default('jira'),
  remote: remoteSourceSchema.optional().catch(undefined),
  results: z.string().trim().min(1).optional(),
}).passthrough()
export type TinsnipsConfig = z.infer<typeof tinsnipsConfigSchema>

export interface LoadedTinsnipsConfig {
  liveActions: boolean
  liveActionCards: string[]
  source: TinsnipsConfig['source']
  remote: z.infer<typeof remoteSourceSchema> | null
  ownerLogins: string[]
  results: string | null
}

/** Live writes need the switch and a named card. An empty list keeps every card off. */
export function liveActionAllowed(config: LoadedTinsnipsConfig, cardKey: string, isolated = false): boolean {
  if (isolated) return true
  return config.liveActions === true && config.liveActionCards.includes(cardKey)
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
    liveActionCards: parsed.live_action_cards,
    source: parsed.source,
    remote: parsed.remote ?? null,
    ownerLogins,
    results: parsed.results ?? null,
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
