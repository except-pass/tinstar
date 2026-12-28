import { useEffect, useState } from 'react'
import { apiFetch } from '../apiClient'
import { presets, type ViewCatalog, type ViewResult } from '../shared/executiveViews'
import { ExecutivePage } from './ExecutivePage'
import type { RegistryChange } from './Ungrouped'
import { ViewControls } from './views'
import { loadView, request, ViewError } from './views/client'
import type { Selection } from './views/Editor'

interface Page extends ViewResult { selection: Selection }

function page(result: ViewResult, previous?: Selection): Page {
  const selection = result.view ? { scope: result.view, saved: result.view }
    : result.scope ? { scope: result.scope } : previous ?? { scope: presets(result.report)[0]! }
  return { ...result, selection }
}

export function ExecutiveRoute() {
  const [active, setActive] = useState<Page>()
  const [catalog, setCatalog] = useState<ViewCatalog>()
  const [presenting, setPresenting] = useState(false)
  const [readMode, setReadMode] = useState<'initial' | 'refresh' | 'idle'>('initial')
  const loading = readMode !== 'idle'
  const [error, setError] = useState('')

  function unavailable(message: string) {
    setActive(undefined)
    setCatalog(undefined)
    setPresenting(false)
    setError(message)
  }

  useEffect(() => {
    if (readMode === 'idle') return
    const controller = new AbortController()
    async function read() {
      try {
        const result = await loadView(active?.selection, false, readMode === 'refresh', controller.signal)
        if (!controller.signal.aborted) {
          setActive(page(result, active?.selection))
          setError('')
        }
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof ViewError) unavailable(error.message)
        else if (active) setActive({ ...active, report: { ...active.report, stale: true } })
        else setError('Report unavailable. Try refreshing.')
      } finally {
        if (!controller.signal.aborted) setReadMode('idle')
      }
    }
    void read()
    return () => controller.abort()
  }, [readMode, active])

  async function inventory() {
    try { setError(''); setCatalog(await request<ViewCatalog>({ action: 'catalog' })) }
    catch (error) {
      if (error instanceof ViewError) unavailable(error.message)
      else setError('Could not load the initiative catalog.')
    }
  }

  async function write(change: RegistryChange) {
    if (!active) return
    const response = await apiFetch('/api/executive-report/registry', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: active.report.registryRevision, changes: [change] }),
    })
    if (response.status === 403 || response.status === 401) {
      unavailable('Access to this report is unavailable.')
      return
    }
    if (response.status === 409) throw new Error('The reporting map changed. Refresh and try again.')
    if (!response.ok) throw new Error('Could not save the reporting map.')
    // The registry response has owner-wide data. Re-resolve the saved selection before rendering.
    setReadMode('refresh')
    await inventory()
  }

  if (!active) return <main className="executive">
    <div className="ex-wrap">
      <a href="?">Overview</a>
      <h1>Executive overview</h1>
      <p role="status">{loading ? 'Reading report…' : error}</p>
      {!loading && <button onClick={() => setReadMode('refresh')}>Retry</button>}
      {!loading && new URL(location.href).searchParams.has('audience') && <p>
        <a href="?view=executive">Open the Executive view</a>
      </p>}
    </div>
  </main>

  const { report, selection, unavailable: missing } = active
  return <ExecutivePage report={error ? { ...report, warnings: [...report.warnings, error] } : report} scope={selection.scope} catalog={catalog}
    presenting={presenting} onPrint={report.initiatives.length ? () => window.print() : undefined}
    controls={<ViewControls refreshing={loading} report={report} selection={selection} unavailable={missing} onUnavailable={unavailable}
      onScope={(report, _scope, selection, unavailable) => setActive({ report, selection, unavailable })}
      onPresent={setPresenting} />}
    onOpenInventory={() => { setCatalog(undefined); void inventory() }} onRegistryChange={report.ungrouped && catalog && !loading ? write : undefined}
    onRefresh={loading ? undefined : () => setReadMode('refresh')} />
}
