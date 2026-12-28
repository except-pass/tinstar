import { useEffect } from 'react'
import { waitingIds } from '../../shared/tinsnipsWaiting'
import type { PendingDecision } from './pendingDecisions'
import type { QueueAnswer } from './types'

export function waitingCount(queue: QueueAnswer, excluded: Iterable<string>) {
  const ids = waitingIds(queue.cards, queue.topics)
  let count = queue.counts.waiting ?? ids.size
  for (const id of excluded) if (ids.delete(id)) count--
  return Math.max(0, count)
}

export function useAppBadge(queue: QueueAnswer | null, pending: PendingDecision[], preparing: string[]) {
  const count = queue && !queue.sample
    ? waitingCount(queue, [...preparing, ...pending.filter(item => item.state !== 'failed').map(item => item.cardId)])
    : null
  useEffect(() => {
    // The private test copy exercises the live API with invented cards.
    if (count === null || document.querySelector('meta[name="tinsnips-test-copy"]')) return
    document.title = count ? `(${count}) TinSnips · Card review` : 'TinSnips · Card review'
    // Badging is optional and may be rejected even on a supported browser.
    const update = async () => {
      if (count) await navigator.setAppBadge?.(count)
      else await navigator.clearAppBadge?.()
    }
    void update().catch(() => {})
  }, [count, queue])
}
