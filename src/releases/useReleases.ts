import { usePollTimer } from '../hooks/usePollTimer'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '../apiClient'
import type { ReleasesRead } from '../shared/releases'

/** One app-wide sequential observation also supplies the unique-PR navigation badge. */
export function useReleases(slowMs?: number) {
  const [data, setData] = useState<ReleasesRead | null>(null), [error, setError] = useState<string | null>(null)
  const refreshRef = useRef<(tag?: string) => void>(() => {})
  const tagRef = useRef<string | undefined>(undefined)
  const poll = usePollTimer(slowMs)
  useEffect(() => {
    let stopped = false, pending: AbortController | null = null
    async function read() {
      if (pending || stopped) return
      pending = new AbortController()
      const deadline = setTimeout(() => pending?.abort(), 60_000)
      let refreshing = false
      try {
        const res = await apiFetch(`/api/releases${tagRef.current ? `?tag=${encodeURIComponent(tagRef.current)}` : ''}`, { signal: pending.signal }), body = await res.json()
        if (!res.ok || !body.ok || !Array.isArray(body.data?.pulls)) throw new Error('Release observation unavailable')
        refreshing = !!body.data.refreshing
        if (!stopped) { setData(body.data); setError(null) }
      } catch { if (!stopped) setError('Release sources unavailable. Retained records are last known; deployment remains unknown.') }
      finally { clearTimeout(deadline); pending = null; if (!stopped) poll.schedule(read, refreshing) }
    }
    refreshRef.current = tag => { tagRef.current = tag; poll.cancel(); void read() }
    void read()
    return () => { stopped = true; poll.cancel(); pending?.abort() }
  }, [poll])
  return { data, error, refresh: useCallback((tag?: string) => refreshRef.current(tag), []) }
}
