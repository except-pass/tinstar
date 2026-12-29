import { useEffect } from 'react'
import { waitingIds } from '../../shared/tinsnipsWaiting'
import type { PendingDecision } from './pendingDecisions'
import type { QueueAnswer } from './types'

export function waitingCount(queue: QueueAnswer, excluded: Iterable<string>) {
  let count = queue.counts.waiting
  if (count === undefined) return undefined
  const ids = waitingIds(queue.cards, queue.topics)
  for (const id of excluded) if (ids.delete(id)) count--
  return Math.max(0, count)
}

export function useAppBadge(queue: QueueAnswer | null, pending: PendingDecision[], preparing: string[], clear: boolean) {
  const count = clear ? 0 : queue && !queue.sample
    ? waitingCount(queue, [...preparing, ...pending.filter(item => item.state !== 'failed').map(item => item.cardId)])
    : undefined
  useEffect(() => {
    // The private test copy exercises the live API with invented cards.
    if (count === undefined || document.querySelector('meta[name="tinsnips-test-copy"]')) return
    // Badging is optional and may be rejected even on a supported browser.
    const update = async () => {
      if (count) await navigator.setAppBadge?.(count)
      else await navigator.clearAppBadge?.()
    }
    void update().catch(() => {})
  }, [count, queue])
}
