import { usePollTimer } from '../hooks/usePollTimer'
import { useEffect, useState } from 'react'
import { apiFetch } from '../apiClient'
import { WORKFLOW_SAVED } from './workflowSaved'
import { retainReviewEvidence, type ReviewQueueRead } from '../shared/reviews'
import type { DeskQueue } from '../shared/reconciliationQueue'

export const useDeskQueue = (slowMs?: number) => useQueueRead<DeskQueue>(false, slowMs)
export const useReviewQueue = (slowMs?: number) => useQueueRead<ReviewQueueRead>(true, slowMs)

function useQueueRead<T extends DeskQueue | ReviewQueueRead>(reviewsOnly: boolean, slowMs?: number) {
  const [queue, setQueue] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const poll = usePollTimer(slowMs)
  useEffect(() => {
    let stopped = false, pending: AbortController | null = null
    async function read(force = false) {
      poll.cancel()
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      const deadline = setTimeout(() => controller.abort(), 60_000)
      let refreshing = false
      try {
        const res = await apiFetch(`/api/reconciliation/queue${reviewsOnly ? `?view=reviews${force ? '&refresh=1' : ''}` : force ? '?refresh=1' : ''}`, { signal: controller.signal, headers: { 'X-Tinstar-UI': '1' } })
        const body = await res.json()
        if (!res.ok || !body.ok || !Array.isArray(reviewsOnly ? body.data?.reviews?.items : body.data?.items)) throw new Error('queue unavailable')
        refreshing = body.data.refreshing === true
        if (!stopped && pending === controller) { setQueue(previous => reviewsOnly ? retainReviewEvidence(body.data, previous) as T : body.data); setError(null) }
      } catch { if (!stopped && pending === controller) setError('Queue source unavailable; retained items are last-known. Readiness requires verification.') }
      finally { clearTimeout(deadline); if (!stopped && pending === controller) poll.schedule(read, refreshing) }
    }
    const refresh = () => { void read(true) }
    window.addEventListener(WORKFLOW_SAVED, refresh)
    void read()
    return () => { window.removeEventListener(WORKFLOW_SAVED, refresh); stopped = true; poll.cancel(); pending?.abort() }
  }, [reviewsOnly, poll])
  return { queue, error }
}
