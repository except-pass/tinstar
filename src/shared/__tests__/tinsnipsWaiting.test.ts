import { expect, it } from 'vitest'
import { waitingIds } from '../tinsnipsWaiting'

it('counts each actionable line once and leaves out work still being prepared', () => {
  const row = (id: string, group = 'needs_input', snipState?: string) =>
    ({ id, group, snipState, liveActionAllowed: true })
  const cards = [
    row('individual'), row('both', 'recommended'), row('reading', 'gathering'),
    row('making', 'recommended', 'preparing'), row('finished', 'gathering', 'ready'),
    row('fallback', 'gathering', 'fallback'), { ...row('unavailable'), liveActionAllowed: false },
  ]
  const topics = [{ cards: [row('both'), row('making'), row('topic')] }]
  expect(waitingIds(cards, topics)).toEqual(new Set(['individual', 'both', 'finished', 'fallback', 'topic']))
})

it('excludes skipped cards even in topics until the queue restores them', () => {
  const card = { id: 'review', liveActionAllowed: true }
  const topics = [{ cards: [card] }]
  expect(waitingIds([{ ...card, group: 'skipped', snipState: 'ready' }], topics)).toEqual(new Set())
  expect(waitingIds([{ ...card, group: 'recommended' }], topics)).toEqual(new Set([card.id]))
})
