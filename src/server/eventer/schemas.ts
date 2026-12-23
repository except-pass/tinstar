import { z } from 'zod'
import {
  eventerConditionSchema,
  eventerEnvironmentSchema,
  eventerFamilySchema,
  eventerLifetimeSchema,
} from '../../shared/eventer'

const shortLabel = z.string().trim().min(1).max(256)
const identifier = z.string().trim().min(1).max(256)
const bodyText = z.string().trim().min(1).max(4000)

export const eventsToolSchema = z.object({
  action: z.enum(['discover', 'sources', 'history', 'inspect', 'wait_report']),
  family: eventerFamilySchema.optional(),
  event_type: shortLabel.optional(),
  kind: z.enum(['fact', 'state', 'coverage_gap']).optional(),
  after: shortLabel.optional(),
  limit: z.number().int().min(1).max(500).optional(),
  event_id: identifier.optional(),
}).strict()
export type EventsToolInput = z.infer<typeof eventsToolSchema>

export const subscriptionsActionInputSchema = z.object({
  kind: z.enum(['wake_me', 'notify', 'webhook', 'resolve_wait']),
  target_id: identifier.optional(),
  message: bodyText.optional(),
}).strict()

export const subscriptionsToolSchema = z.object({
  action: z.enum(['create', 'list', 'inspect', 'pause', 'resume', 'cancel', 'redeliver']),
  operation_id: z.string().trim().min(1).max(128).optional(),
  label: shortLabel.optional(),
  family: eventerFamilySchema.optional(),
  condition: eventerConditionSchema.optional(),
  lifetime: eventerLifetimeSchema.optional(),
  watch_action: subscriptionsActionInputSchema.optional(),
  card_binding: z.unknown().optional(),
  listener_id: identifier.optional(),
  delivery_id: identifier.optional(),
  reason: bodyText.optional(),
  status: z.enum(['armed', 'paused', 'matched', 'timed_out', 'expired', 'cancelled', 'failed_to_arm']).optional(),
  caller_id: shortLabel.optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).strict()
export type SubscriptionsToolInput = z.infer<typeof subscriptionsToolSchema>

const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/)
const scalar = z.union([z.boolean(), z.number().finite(), z.string().max(512)])
const operation = { operation_id: z.string().trim().min(1).max(128) }
const version = { ...operation, name: shortLabel.max(160), version: z.number().int().positive().max(999999) }
const emission = { ...version, environment: eventerEnvironmentSchema, values: z.record(field, scalar) }
const control = { ...operation, observer_id: identifier }
export const publishToolSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('register'), ...version, family: eventerFamilySchema,
    fields: z.record(field, z.enum(['string', 'number', 'boolean'])) }).strict(),
  z.object({ action: z.literal('fact'), ...emission }).strict(),
  z.object({ action: z.literal('state'), ...emission, ttl_ms: z.number().int().min(1000).max(86_400_000) }).strict(),
  z.object({ action: z.literal('create'), ...version, environment: eventerEnvironmentSchema,
    source: shortLabel, interval_ms: z.number().int().min(1000).max(86_400_000) }).strict(),
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('pause'), ...control }).strict(),
  z.object({ action: z.literal('resume'), ...control }).strict(),
  z.object({ action: z.literal('cancel'), ...control }).strict(),
])
export type PublishToolInput = z.infer<typeof publishToolSchema>
