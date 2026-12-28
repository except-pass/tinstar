import { voiceModel } from './snipVoice'
import { z } from 'zod'

export const feedbackCategories = {
  jargon: 'Too much jargon',
  background_missing: 'Not enough background',
  hard_to_understand: 'Hard to understand',
  too_dense: 'Writing too dense',
  too_long: 'Too long',
  too_little_detail: 'Too little detail',
  irrelevant_details: 'Irrelevant details',
  before_after_missing: 'Missing before/after',
  evidence_insufficient: 'Insufficient evidence',
  factually_incorrect: 'Factually incorrect',
  poor_visuals: 'Poor visuals',
  poor_narration: 'Poor narration',
}

const version = z.object({
  snip_version: z.string().optional(),
  card_key: z.string().min(1),
  review_cycle_id: z.string(),
  packet_version: z.string().nullable(),
  result_version: z.string(),
  text: z.string(),
  clip_sha256: z.string().nullable(),
})
const rating = z.enum(['up', 'down']).nullable()
const categories = z.array(z.enum(Object.keys(feedbackCategories) as [string, ...string[]]))
export const feedbackSubject = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['snip', 'summary']), version }),
  z.object({ type: z.literal('group'), topic: z.string(), members: z.array(version).min(1) }),
])
const transcript = z.object({
  text: z.string(), state: z.enum(['automatic', 'confirmed', 'deleted']), job_id: z.string().min(1),
  model: z.literal(voiceModel), revision: z.number().int().nonnegative().optional(),
})
export const remakeState = z.object({
  expected_at: z.string().optional(),
  step: z.string().optional(),
  state: z.enum(['requested', 'ready', 'failed']),
  reason: z.string().optional(),
  subject: feedbackSubject.optional(),
})
export const feedbackEvent = z.discriminatedUnion('kind', [
  z.object({ event_id: z.string().regex(/^[a-zA-Z0-9_-]+$/), kind: z.literal('remake'), payload: z.object({ state: z.literal('requested') }) }),
  z.object({ event_id: z.string().min(1), kind: z.literal('transcript'), payload: transcript }),
  z.object({ event_id: z.string().min(1), kind: z.literal('rating'), payload: z.object({ value: rating }) }),
  z.object({ event_id: z.string().min(1), kind: z.literal('categories'), payload: z.object({ ids: categories, taxonomy: z.literal(1) }) }),
  z.object({ event_id: z.string().min(1), kind: z.literal('text'), payload: z.object({
    text: z.string(),
    edit: z.object({ id: z.string().min(1), revision: z.number().int().positive() }).optional(),
  }) }),
])
export const feedbackRequest = z.object({
  scope: z.enum(['live', 'isolated']),
  subject: feedbackSubject,
  events: z.array(feedbackEvent),
})
export const feedbackState = z.object({
  remake: remakeState.optional(), seq: z.number(), rating, ids: z.array(z.string()), text: z.string(), transcript: transcript.optional(),
})
export type FeedbackSubject = z.infer<typeof feedbackSubject>
export type FeedbackEvent = z.infer<typeof feedbackEvent>
type Change<T> = T extends FeedbackEvent ? Omit<T, 'event_id'> : never
export type FeedbackChange = Change<FeedbackEvent>
export type FeedbackState = z.infer<typeof feedbackState>
export const emptyFeedback: FeedbackState = { seq: 0, rating: null, ids: [], text: '' }

export function automaticTranscript(job_id: string, text: string): Extract<FeedbackEvent, { kind: 'transcript' }> {
  return { kind: 'transcript', event_id: 'voice:' + job_id, payload: { job_id, text, state: 'automatic', model: voiceModel } }
}

export function applyFeedback(state: FeedbackState, event: FeedbackChange): FeedbackState {
  switch (event.kind) {
    case 'remake': return { ...state, remake: event.payload }
    case 'rating': return { ...state, rating: event.payload.value }
    case 'categories': return { ...state, ids: event.payload.ids }
    case 'text': return { ...state, text: event.payload.text }
    case 'transcript':
      if (event.payload.state === 'deleted' && state.transcript?.job_id !== event.payload.job_id) return state
      if (state.transcript?.job_id === event.payload.job_id &&
          (state.transcript.state === 'deleted' || (event.payload.state === 'automatic' && event.payload.revision === undefined) ||
            (state.transcript.revision ?? -1) >= (event.payload.revision ?? 0))) return state
      return { ...state, transcript: event.payload }
  }
}
