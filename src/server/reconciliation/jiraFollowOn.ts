import { z } from 'zod'

export const followOnProperty = 'tinstar.work.follow-on'
export const followOnActor = 'Tin Star follow-on'
export const followOnHistoryType = 'tinstar:follow-on'

const jiraId = z.string().regex(/^[1-9]\d*$/)
export const followOnReceipt = z.object({
  operation_id: z.string().uuid(),
  queued_at: z.string().datetime(),
  owner: z.string().min(1),
  author: z.string().min(1),
  link_id: jiraId,
  predecessor_id: jiraId,
  predecessor_key: z.string().min(1),
  done_episode: jiraId.nullable(),
  history: z.object({ total: z.number().int().nonnegative(), last: jiraId.nullable() }),
})
export type FollowOnReceipt = z.infer<typeof followOnReceipt>
export type FollowOnQueueResult = {
  result: 'follow-on-withheld' | 'follow-on-planned' | 'follow-on-queued' | 'follow-on-unconfirmed' | 'follow-on-rejected'
  operationId?: string
  detail: string
}

export type JiraPrerequisite = {
  links: Array<{ id: string; target_key: string }>
  state: 'satisfied' | 'blocking' | 'unknown'
  status: string | null
  doneEpisode?: string | null
  reason: string
}
