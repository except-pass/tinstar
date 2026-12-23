import { workflowBranchTopic, workflowCompletionTopic, workflowToken } from '../../../event-publisher/ownerRouting.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

const token = /^[a-zA-Z0-9_-]+$/
export const waitStateTopic = z.string().refine(value => {
  const [namespace, kind, ...parts] = value.split('.')
  return isWorkflowWait(value) ||
    namespace === 'tinstar' && kind === 'state' && parts.length >= 2 && parts.every(part => token.test(part))
}, 'Use one exact state or workflow subject')
const scalar = z.union([z.boolean(), z.number().finite(), z.string()])
const conditionShape = z.object({ field: z.string().regex(token), equals: scalar }).strict()
const marker = 'tinstar-wait-v1 '

export type WaitCondition = z.infer<typeof conditionShape> & { topic: string; reason: string }

function comparison(line: string) {
  return conditionShape.safeParse(JSON.parse(line.slice(marker.length)))
}

export function parseWaitCondition(type: string | null, target: string, condition: string): WaitCondition | null {
  if (type !== 'Event') return null
  const [line = '', ...context] = condition.split(/\r?\n/)
  if (!line.startsWith(marker)) return null
  const topic = waitStateTopic.safeParse(target)
  if (!topic.success) throw new Error('Expected one exact state topic in the Jira blocker target')
  let parsed: ReturnType<typeof comparison>
  try { parsed = comparison(line) }
  catch { throw new Error('Expected one JSON equality condition in the Jira blocker') }
  if (!parsed.success) throw new Error('Expected a single field and a typed equality value in the Jira blocker')
  return { ...parsed.data, topic: topic.data, reason: context.join('\n').trim() }
}

export function sameWaitComparison(before: string, after: string) {
  const [first = ''] = before.split(/\r?\n/, 1)
  const [second = ''] = after.split(/\r?\n/, 1)
  if (!first.startsWith(marker) || !second.startsWith(marker)) return false
  try {
    const left = comparison(first), right = comparison(second)
    return left.success && right.success && isDeepStrictEqual(left.data, right.data)
  } catch { return false }
}

export function waitTerms(condition: WaitCondition) {
  return JSON.stringify([condition.topic, condition.field, condition.equals])
}

const stateSchema = z.object({
  schema: z.literal('tinstar.state.v1'),
  kind: z.literal('state'),
  event_id: z.string().min(1),
  source_id: z.string().min(1),
  topic: waitStateTopic,
  observed_at: z.string().datetime({ offset: true }),
  fresh_until: z.string().datetime({ offset: true }),
  revision: z.number().int().nonnegative().safe().optional(),
  state: z.record(z.string().regex(token), scalar).nullable(),
})
export type WaitState = z.infer<typeof stateSchema> & { revisionWatermark?: number }

export function readWaitState(subject: string, payload: unknown, now = Date.now()): WaitState | null {
  const parsed = stateSchema.safeParse(payload)
  if (!parsed.success || parsed.data.topic !== subject) return null
  const state = parsed.data
  const at = Date.parse(state.observed_at)
  return at <= now && at < Date.parse(state.fresh_until) ? state : null
}

export function newerWaitState(previous: WaitState | undefined, next: WaitState): WaitState | undefined {
  if (!previous) return next
  if (previous.event_id === next.event_id) return undefined
  const watermark = previous.source_id === next.source_id ? previous.revisionWatermark ?? previous.revision : undefined
  if (watermark !== undefined && next.revision !== undefined && next.revision < watermark) return undefined
  const order = Date.parse(next.observed_at) - Date.parse(previous.observed_at)
  if (order < 0) return undefined
  if (order === 0) {
    // Conflicting observations with the same order cannot establish current truth.
    const same = previous.source_id === next.source_id && previous.revision === next.revision &&
      isDeepStrictEqual(previous.state, next.state)
    if (same) return undefined
    next = { ...next, state: null }
  }
  return next.revision === undefined && watermark !== undefined ? { ...next, revisionWatermark: watermark } : next
}

export const releaseTopic = 'tinstar.state.release.cmsandbox.prod'
export const shaPattern = /^[a-f0-9]{40,64}$/

export function isWorkflowWait(topic: string) {
  return workflowCompletionTopic.test(topic) || workflowBranchTopic.test(topic)
}

export function matchesWait(condition: WaitCondition, state: WaitState | undefined, now = Date.now()) {
  if (!state?.state || state.topic !== condition.topic || Date.parse(state.observed_at) > now ||
      now >= Date.parse(state.fresh_until) || !Object.hasOwn(state.state, condition.field)) return false
  if (workflowBranchTopic.test(state.topic) && condition.field === 'revision') {
    return typeof condition.equals === 'string' && shaPattern.test(condition.equals.toLowerCase()) &&
      state.state.revision === workflowToken(condition.equals.toLowerCase())
  }
  if (state.state[condition.field] !== condition.equals) return false
  if (state.topic === releaseTopic && condition.field === 'publishedRevision') {
    return state.state.status === 'published' &&
      typeof state.state.publishedRevision === 'string' &&
      shaPattern.test(state.state.publishedRevision) &&
      state.state.revision === state.state.publishedRevision
  }
  return true
}

export type JiraEventWait = {
  cardId: string
  issueId: string
  key: string
  generation: string
  owner: string | null
  condition: WaitCondition
}

export type WorkWakeRoute = { mate: string; home: string; task: string | null; spawn: string | null; incarnation?: number }
export type WorkWakeAttempt = { epoch: string; sequence: number; started: number }

export function workWakeId(wait: JiraEventWait) {
  return 'event:wait-' + createHash('sha256').update(JSON.stringify([wait.cardId, wait.generation])).digest('hex')
}

export function workWakeRouteKey(route: WorkWakeRoute) {
  const binding: (string | number | null)[] = [route.mate, route.home, route.task]
  if (route.incarnation !== undefined) binding.push(route.incarnation)
  return createHash('sha256').update(JSON.stringify(binding)).digest('hex')
}

export function workWake(wait: JiraEventWait, route: WorkWakeRoute, state: WaitState) {
  const { topic, field, equals } = wait.condition
  const branch = workflowBranchTopic.test(topic)
  const context = route.task === null ? 'the card and evidence' : 'the card, linked work and volatile state'
  return {
    schema: 'tinstar.inbox.v1',
    event_id: workWakeId(wait),
    topic: `inbox.mate.${route.mate}`,
    kind: 'work_wait',
    route_key: workWakeRouteKey(route),
    observed_at: state.observed_at,
    body: `Tin Star observed a satisfied Jira wait. Recheck ${context} before acting. The evidence does not grant work or permissions.\n` +
      JSON.stringify({ card: wait.cardId, issue: wait.key, generation: wait.generation, task: route.task,
        spawn: route.spawn, condition: branch ? { topic, field, equals } : wait.condition,
        source: branch ? 'github:workflow-deployment' : state.source_id, evidence_event: state.event_id,
        observed_at: state.observed_at, fresh_until: state.fresh_until }),
  }
}

export function workWaitRenudgeId(wait: JiraEventWait) {
  return 'event:wait-renudge-' + createHash('sha256').update(JSON.stringify([wait.cardId, wait.generation])).digest('hex')
}

/** One-time reminder emitted when a delivered wait generation stays in Waiting For. */
export function workWaitRenudge(wait: JiraEventWait, route: WorkWakeRoute, firedAt: string) {
  return {
    schema: 'tinstar.inbox.v1',
    event_id: workWaitRenudgeId(wait),
    topic: `inbox.mate.${route.mate}`,
    kind: 'work_wait_renudge',
    route_key: workWakeRouteKey(route),
    observed_at: firedAt,
    body: `This wait fired at ${firedAt} and cannot fire again. Clear it or write the next wait.\n` +
      JSON.stringify({ card: wait.cardId, issue: wait.key, generation: wait.generation,
        fired_at: firedAt, condition: wait.condition }),
  }
}
