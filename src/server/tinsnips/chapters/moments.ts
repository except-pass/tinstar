import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import type { CardMoments } from './types'

const momentsFileSchema = z.record(z.string(), z.record(z.string(), z.array(z.object({
  at_s: z.number().nonnegative(), label: z.string().trim().min(1), source: z.string().trim().min(1),
}))))

/** Reads the private moments file: card key -> attachment id -> moments. No file means no named moments. */
export function readMoments(path: string): Record<string, CardMoments> {
  return existsSync(path) ? momentsFileSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : {}
}
