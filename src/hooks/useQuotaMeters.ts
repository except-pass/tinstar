import { useEffect, useRef, useSyncExternalStore } from 'react'
import { apiFetch } from '../apiClient'
import type { QuotaMeterSnapshot } from '../server/quota/parse'

const POLL_MS = 5_000

const EMPTY: QuotaMeterSnapshot = {
  checkedAt: null,
  fetchedAt: null,
  commandError: null,
  providers: [],
}

let state: QuotaMeterSnapshot = EMPTY
const listeners = new Set<() => void>()
let inflight = false

function emit() { for (const listener of listeners) listener() }

async function doFetch() {
  if (inflight) return
  inflight = true
  try {
    const res = await apiFetch('/api/quota')
    if (res.ok) state = await res.json() as QuotaMeterSnapshot
  } catch {
    // Keep the last reading when the cockpit cannot reach the server.
  } finally {
    inflight = false
    emit()
  }
}

export function useQuotaPolling(slowMs?: number) {
  const started = useRef(false)
  useEffect(() => {
    if (!started.current || !slowMs) void doFetch()
    started.current = true
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void doFetch()
    }, slowMs ?? POLL_MS)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [slowMs])
}

function onVisibility() {
  if (document.visibilityState === 'visible') void doFetch()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useQuotaMeters(): QuotaMeterSnapshot {
  return useSyncExternalStore(subscribe, () => state, () => EMPTY)
}
