import { useEffect, useState } from 'react'
import type { ReportInitiative } from '../shared/executiveReport'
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
  return { ...result, selection: { ...selection } }
}

export function ExecutiveRoute() {
  const [active, setActive] = useState<Page | Pick<Page, 'selection'>>()
  const [catalog, setCatalog] = useState<ViewCatalog>()
  const [presenting, setPresenting] = useState(false)
  const [readMode, setReadMode] = useState<'initial' | 'refresh' | 'writing' | 'idle'>('initial')
  const loading = readMode !== 'idle'
  const projected = active && 'report' in active ? active : undefined
  const [error, setError] = useState('')

  function unavailable(message: string) {
    setActive(current => current && { selection: current.selection })
    setCatalog(undefined)
    setPresenting(false)
    setError(message)
  }

  useEffect(() => {
    if (readMode === 'idle' || readMode === 'writing') return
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
        else if (projected) setActive({ ...projected, report: { ...projected.report, stale: true } })
        else setError('Report unavailable. Try refreshing.')
      } finally {
        if (!controller.signal.aborted) setReadMode('idle')
      }
    }
    void read()
    return () => controller.abort()
  }, [readMode, active, projected])

  async function updateSentence(group: ReportInitiative, text?: string) {
    if (!projected || !group.update || presenting) return
    try {
      const result = await request<Pick<ReportInitiative, 'sentence' | 'supportingIds' | 'update'>>({
        action: 'sentence', scope: projected.selection.scope, groupId: group.id, revision: group.update.revision, text,
      })
      setActive(previous => {
        if (!previous || !('report' in previous) || previous.selection !== projected.selection) return previous
        const initiatives = previous.report.initiatives.map(item =>
          (text ? item.id === group.id && item.update?.revision === group.update?.revision : item === group)
            ? { ...item, ...result } : item)
        return { ...previous, report: { ...previous.report, initiatives } }
      })
    } catch (error) {
      if (error instanceof ViewError && [401, 403].includes(error.status)) unavailable(error.message)
      if (text) throw error
    }
  }

  useEffect(() => {
    if (!presenting) for (const group of projected?.report.initiatives ?? []) {
      if (group.update?.pending) void updateSentence(group)
    }
  }, [projected?.selection, presenting])

  async function inventory() {
    try { setError(''); setCatalog(await request<ViewCatalog>({ action: 'catalog' })) }
    catch (error) {
      if (error instanceof ViewError) unavailable(error.message)
      else setError('Could not load the initiative catalog.')
    }
  }

  async function write(change: RegistryChange) {
    if (!projected || loading || presenting) return
    setReadMode('writing')
    try {
      const response = await apiFetch('/api/executive-report/registry', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: projected.report.registryRevision, changes: [change] }),
      }).catch(() => undefined)
      if (!response || response.status === 408 || response.status >= 500) {
        unavailable('Report unavailable. Retry to check the reporting map.')
        return
      }
      if (response.status === 403 || response.status === 401) {
        unavailable('Access to this report is unavailable.')
        return
      }
      if (response.status === 409) throw new Error('The reporting map changed. Refresh and try again.')
      if (!response.ok) throw new Error('Could not save the reporting map.')
      setActive({ selection: projected.selection })
      setCatalog(undefined)
      setReadMode('refresh')
    } finally {
      setReadMode(mode => mode === 'writing' ? 'idle' : mode)
    }
  }

  if (!projected) return <main className="executive">
    <div className="ex-wrap">
      <a href="?">Overview</a>
      <h1>Executive overview</h1>
      <p role="status">{loading ? active ? 'Report unavailable. Reloading the selected view…' : 'Reading report…' : error}</p>
      {(!loading || active) && <button disabled={loading} onClick={() => setReadMode('refresh')}>Retry</button>}
      {loading && active && <button disabled title="Reloading the selected view">Present</button>}
      {!loading && new URL(location.href).searchParams.has('audience') && <p>
        <a href="?view=executive">Open the Executive view</a>
      </p>}
    </div>
  </main>

  const { report, selection, unavailable: missing } = projected
  return <ExecutivePage report={error ? { ...report, warnings: [...report.warnings, error] } : report} scope={selection.scope} catalog={catalog}
    onSentence={presenting || report.stale || loading ? undefined : updateSentence}
    presenting={presenting} onPrint={report.initiatives.length ? () => window.print() : undefined}
    controls={<ViewControls refreshing={loading} report={report} selection={selection} unavailable={missing} onUnavailable={unavailable}
      onScope={(report, _scope, selection, unavailable) => setActive({ report, selection, unavailable })}
      onPresent={setPresenting} />}
    onOpenInventory={() => { setCatalog(undefined); void inventory() }} onRegistryChange={report.ungrouped && catalog && (!loading || readMode === 'writing') ? write : undefined}
    onRefresh={loading ? undefined : () => setReadMode('refresh')} />
}
