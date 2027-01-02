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
  live_action_cards: z.array(z.string().trim().min(1)).default([]),
  source: z.enum(['jira', 'remote', 'isolated']).default('jira'),
  remote: remoteSourceSchema.optional().catch(undefined),
  no_write_hosts: z.array(z.string()).catch([]),
  test_identity: testIdentitySchema.optional().catch(undefined),
  results: z.string().trim().min(1).optional(),
  intake: z.boolean().default(false),
  intake_cards: z.array(z.string().trim().min(1)).optional().catch([]),
  reviews_per_hour: z.number().int().min(0).max(1000).default(6),
  review_size_ceiling: z.number().int().positive().catch(120_000),
  snips_per_day: z.number().int().min(0).max(1000).default(20),
  model_command: z.string().trim().min(1).optional(),
}).passthrough()
export type TinsnipsConfig = z.infer<typeof tinsnipsConfigSchema>

export interface LoadedTinsnipsConfig {
  liveActions: boolean
  liveActionCards: string[]
  source: TinsnipsConfig['source']
  remote: z.infer<typeof remoteSourceSchema> | null
  ownerLogins: string[]
  /** Computers that may read, but never decide. */
  noWriteHosts: string[]
  /** Only the test copy (pilot.ts) uses it. */
  testIdentity: TestIdentity | null
  results: string | null
  intake: boolean
  intakeCards: string[] | null
  reviewsPerHour: number
  reviewSizeCeiling: number
  snipsPerDay: number
  modelCommand: string | null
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
    noWriteHosts: parsed.no_write_hosts,
    testIdentity: parsed.test_identity ?? null,
    results: parsed.results ?? null,
    intake: parsed.intake === true,
    intakeCards: parsed.intake_cards ?? null,
    reviewsPerHour: parsed.reviews_per_hour,
    reviewSizeCeiling: parsed.review_size_ceiling,
    snipsPerDay: parsed.snips_per_day,
    modelCommand: parsed.model_command ?? process.env.TINSNIPS_MODEL_COMMAND?.trim() ?? null,
  }
}

function fallbackLoadedConfig(error: unknown): LoadedTinsnipsConfig {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const base = parseLoadedConfig({})
  // An existing but unreadable/malformed config fails closed on intake_cards rather than claiming all cards.
  return code === 'ENOENT' ? base : { ...base, intakeCards: [] }
}

export function loadTinsnipsConfigSync(root = getConfigRoot()): LoadedTinsnipsConfig {
  try {
    return parseLoadedConfig(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')) as Record<string, unknown>)
  } catch (error) {
    return fallbackLoadedConfig(error)
  }
}

export async function loadTinsnipsConfig(root = getConfigRoot()): Promise<LoadedTinsnipsConfig> {
  try {
    return parseLoadedConfig(JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as Record<string, unknown>)
  } catch (error) {
    return fallbackLoadedConfig(error)
  }
}
