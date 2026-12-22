import { z } from 'zod'
import { INSPECTOR_SUBSCRIPTION_SCHEMA } from './types'

/**
 * Review-event subscription configuration.
 * Ships OFF by default (`enabled: false`), strictly dry-run (`dryRun: true`),
 * and uses its own durable consumer (`inspector-review`), never PM Bot's (`tsw-tend`).
 */
export const inspectorSubscriptionSchema = z.object({
  schema: z.literal(INSPECTOR_SUBSCRIPTION_SCHEMA).default(INSPECTOR_SUBSCRIPTION_SCHEMA),
  enabled: z.boolean().default(false),
  dryRun: z.literal(true).default(true),
  stream: z.string().trim().min(1).default('TINSTAR_FACTS'),
  durable: z.string().trim().min(1).default('inspector-review').refine(
    name => name !== 'tsw-tend' && !name.startsWith('pm-bot'),
    'Inspector must use its own subscription durable, never PM Bot or tsw-tend',
  ),
  filterSubject: z.string().trim().min(1).default('tinstar.fact.jira.ticket.>'),
  triggerStatuses: z.array(z.string().trim().min(1)).default(['Ready for Review']),
})

export type InspectorSubscriptionConfig = z.infer<typeof inspectorSubscriptionSchema>

export const DEFAULT_INSPECTOR_SUBSCRIPTION: InspectorSubscriptionConfig =
  inspectorSubscriptionSchema.parse({})

export interface ReviewEventTrigger {
  cardKey: string
  toStatus: string
  eventType: 'status_change' | 'material_evidence_change' | 'manual_cli'
  occurredAt: string
}

/**
 * Decide whether the Inspector subscription starts automatically.
 * Always returns `started: false` under default shipped config (`enabled: false`).
 */
export function startInspectorSubscription(
  rawConfig: unknown = {},
  onTrigger?: (event: ReviewEventTrigger) => Promise<void>,
): {
  started: boolean
  config: InspectorSubscriptionConfig
  reason: string
  dispatchManual: (event: ReviewEventTrigger) => Promise<{ handled: boolean; reason: string }>
} {
  const config = inspectorSubscriptionSchema.parse(rawConfig ?? {})
  if (!config.enabled) {
    return {
      started: false,
      config,
      reason: 'Inspector review event subscription ships OFF by default; run manually first.',
      dispatchManual: async event => {
        if (!onTrigger) return { handled: false, reason: 'No review handler wired' }
        await onTrigger(event)
        return { handled: true, reason: 'Manual dry-run review executed' }
      },
    }
  }

  return {
    started: true,
    config,
    reason: `Inspector dry-run subscription active on durable "${config.durable}"`,
    dispatchManual: async event => {
      if (!onTrigger) return { handled: false, reason: 'No review handler wired' }
      if (event.eventType === 'status_change' && !config.triggerStatuses.includes(event.toStatus)) {
        return { handled: false, reason: `Status "${event.toStatus}" is outside triggerStatuses` }
      }
      await onTrigger(event)
      return { handled: true, reason: 'Dry-run review executed' }
    },
  }
}
