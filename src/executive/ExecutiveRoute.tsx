import { useEffect, useState } from 'react'
import { apiFetch } from '../apiClient'
import type { ExecutiveReport } from '../shared/executiveReport'
import { ExecutivePage } from './ExecutivePage'
import type { RegistryChange } from './Ungrouped'

const endpoint = '/api/executive-report'

export function ExecutiveRoute() {
  const [report, setReport] = useState<ExecutiveReport>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!loading) return
    const controller = new AbortController()
    async function read() {
      try {
        const response = await apiFetch(endpoint, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (response.status === 403 || response.status === 401) {
          setReport(undefined)
          setError('Access to this report is unavailable.')
          return
        }
        if (!response.ok) throw new Error()
        const result = await response.json()
        if (!result.ok || !result.data?.report) throw new Error()
        if (!controller.signal.aborted) {
          setReport(result.data.report)
          setError('')
        }
      } catch {
        if (!controller.signal.aborted) {
          setError('Report unavailable. Try refreshing.')
          setReport(previous => previous && { ...previous, stale: true })
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void read()
    return () => controller.abort()
  }, [loading])

  async function write(change: RegistryChange) {
    const response = await apiFetch(endpoint + '/registry', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: report?.registryRevision, changes: [change] }),
    })
    if (response.status === 403 || response.status === 401) {
      setReport(undefined)
      setError('Access to this report is unavailable.')
      return
    }
    if (response.status === 409) throw new Error('The reporting map changed. Refresh and try again.')
    if (!response.ok) throw new Error('Could not save the reporting map.')
    const result = await response.json()
    if (!result.ok || !result.data?.report) throw new Error('Refresh to check the reporting map.')
    setReport(result.data.report)
    setError('')
  }

  if (!report) return <main className="executive">
    <div className="ex-wrap">
      <a href="?">Overview</a>
      <h1>Executive overview</h1>
      <p role="status">{loading ? 'Reading report…' : error}</p>
      {!loading && <button onClick={() => setLoading(true)}>Retry</button>}
    </div>
  </main>

  return <ExecutivePage report={{ ...report, initiatives: report.initiatives.filter(group => group.executive) }}
    scope={{ depth: 'task', trend: true }} catalog={report.initiatives}
    onRegistryChange={report.ungrouped && !loading ? write : undefined}
    onRefresh={loading ? undefined : () => setLoading(true)} />
}
