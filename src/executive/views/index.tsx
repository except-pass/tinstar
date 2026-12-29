import { useEffect, useRef, useState } from 'react'
import type { ExecutiveReport } from '../../shared/executiveReport'
import { presets, type SavedView, type ViewCatalog, type ViewScope } from '../../shared/executiveViews'
import { Editor, type Selection } from './Editor'
import { loadView, request, ViewError } from './client'
import { SymbolIcon } from '../Artwork'
import { Summary } from './Summary'
import './views.css'

export type { ViewScope } from '../../shared/executiveViews'

interface Props {
  report: ExecutiveReport
  selection?: Selection
  unavailable?: number
  refreshing?: boolean
  onScope(report: ExecutiveReport, scope: ViewScope, selection: Selection, unavailable: number): void
  onPresent(presenting: boolean): void
  onUnavailable?(message: string): void
}

function bookmark(id?: string) {
  const url = new URL(location.pathname, location.origin)
  url.searchParams.set('view', 'executive')
  if (id) url.searchParams.set('audience', id)
  return url
}

export function ViewControls({ report, selection, unavailable, refreshing, onScope, onPresent, onUnavailable }: Props) {
  const [local, setLocal] = useState<Selection>(() => ({ scope: presets(report)[0]! }))
  const current = selection ?? local
  const [views, setViews] = useState<SavedView[]>([])
  const [catalog, setCatalog] = useState<ViewCatalog>()
  const [frozen, setFrozen] = useState<ExecutiveReport>()
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController>()
  const savedId = current.dirty ? undefined : current.saved?.id
  const snapshot = frozen ?? report
  const reopen = views.find(view => view.id === current.reopenId)
  const editingId = current.reopenId ?? current.saved?.id

  function publish(data: ExecutiveReport, next: Selection, missing = 0) {
    setLocal(next)
    onScope(data, next.scope, next, missing)
    history.replaceState(history.state, '', bookmark(next.dirty ? undefined : next.saved?.id))
  }

  function failure(error: unknown) {
    const message = error instanceof Error ? error.message : 'View unavailable.'
    if (error instanceof ViewError && [401, 403, 404, 503].includes(error.status)) {
      setCatalog(undefined)
      setViews([])
      setFrozen(undefined)
      onPresent(false)
      if (onUnavailable) onUnavailable(message)
      else onScope({ ...report, initiatives: [], ungrouped: undefined, warnings: [message] }, current.scope, current, 0)
    } else setNotice(message)
  }

  async function show(next: Selection, present: boolean, refresh = false) {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    try {
      const result = await loadView(next, present, refresh, controller.signal)
      if (controller.signal.aborted) return
      const selected = result.view ? { scope: result.view, saved: result.view }
        : result.scope ? { scope: result.scope } : next
      publish(result.report, selected, result.unavailable)
      setFrozen(present ? result.report : undefined)
      onPresent(present)
      setNotice('')
      setCatalog(undefined)
    } catch (error) {
      if (controller.signal.aborted) return
      // A transport interruption leaves the last verified presentation usable, but dated.
      // Denials and missing saved views still purge it via failure().
      if (refresh && frozen && !(error instanceof ViewError)) {
        const stale = { ...frozen, stale: true }
        setFrozen(stale)
        onScope(stale, current.scope, current, 0)
        return
      }
      throw error
    } finally { if (!controller.signal.aborted) setBusy(false) }
  }

  useEffect(() => () => active.current?.abort(), [])

  function enter() {
    // Freeze the exact projection on screen, even if the source has refreshed since Apply.
    const copy = structuredClone(report)
    delete copy.ungrouped
    for (const group of copy.initiatives) { delete group.update; group.supportingIds = [] }
    setFrozen(copy)
    setNotice('')
    onScope(copy, current.scope, current, 0)
    onPresent(true)
  }
  function exit() {
    setFrozen(undefined)
    onPresent(false)
    void show(current, false).catch(failure)
  }
  useEffect(() => {
    if (!frozen) return
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) exit()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  })

  async function edit() {
    setBusy(true)
    try {
      const editor = await request<{ views: SavedView[]; catalog: ViewCatalog }>({ action: 'editor' })
      setViews(editor.views)
      setCatalog(editor.catalog)
    } catch (error) { failure(error) }
    finally { setBusy(false) }
  }

  async function change<T>(operation: Promise<T>) {
    try { return await operation }
    catch (error) {
      if (error instanceof ViewError && [401, 403, 503].includes(error.status)) failure(error)
      throw error
    }
  }

  return <div className="ev-actions">
    {!frozen && (current.scope.name !== 'Executive' || current.dirty) &&
      <strong>{current.scope.name}{current.dirty && ' · Unsaved'}</strong>}
    {!frozen && !!unavailable && <span role="status">{unavailable} unavailable</span>}
    {notice && <span role="status">{notice}</span>}
    {frozen ? <>
      <button aria-label="Refresh" title="Refresh" disabled={busy} onClick={() => show(current, true, true).catch(failure)}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M20 11a8 8 0 1 0-2 7M20 4v7h-7"/></svg></button>
      <button aria-label="Print" title="Print" disabled={busy} onClick={() => window.print()}>
        <SymbolIcon icon="print" size={16}/></button>
      <button onClick={exit}>Exit presentation</button>
    </> : <>
      <button disabled={busy || refreshing} onClick={edit}><SymbolIcon icon="sliders" size={18}/>Choose initiatives</button>
      {savedId && <button onClick={async () => {
        try { await navigator.clipboard.writeText(bookmark(savedId).href); setNotice('Private link copied.') }
        catch { setNotice('Copy the private link from the address bar.') }
      }}>Copy private link</button>}
      {refreshing && <span role="status">Updating report…</span>}
      <button className="ev-primary" disabled={busy || refreshing || !snapshot.initiatives.length} onClick={enter}><SymbolIcon icon="present" size={18}/>Present</button>
    </>}
    <Summary report={snapshot} scope={current.scope}/>
    {catalog && <Editor report={{ initiatives: catalog }} current={reopen ? { scope: reopen, saved: reopen } : current} views={views} cancel={() => setCatalog(undefined)}
      apply={next => change(show(next, false))}
      save={async (scope, previous) => {
        const saved = await change(request<SavedView>({ action: 'save', scope, previous }))
        setViews([...views.filter(item => item.id !== saved.id), saved])
        if (editingId === saved.id) publish(report, { scope: current.scope, reopenId: saved.id, dirty: true }, unavailable)
        return saved
      }}
      remove={async view => {
        await change(request({ action: 'delete', id: view.id, revision: view.revision }))
        setViews(views.filter(item => item.id !== view.id))
        if (editingId === view.id) publish(report, { scope: current.scope, dirty: true }, unavailable)
      }}/>}
  </div>
}
