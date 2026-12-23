import { z } from 'zod'
import {
  eventerConditionSchema,
  eventerFamilySchema,
  eventerLifetimeSchema,
  eventerWaitRegistrationStateSchema,
} from '../../shared/eventer'
import { waitingForTypes } from '../../shared/waitingForPolicy'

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
  card_id: identifier.optional(),
  wait_type: z.enum(waitingForTypes).optional(),
  owner: shortLabel.optional(),
  registration_state: eventerWaitRegistrationStateSchema.optional(),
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
