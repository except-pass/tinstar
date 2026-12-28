import { useEffect, useRef, useState } from 'react'
import { SymbolIcon } from '../Artwork'
import { presets, type ViewCatalog, type SavedView, type ViewGroup, type ViewScope } from '../../shared/executiveViews'

export interface Selection {
  scope: ViewScope
  saved?: SavedView
  reopenId?: string
  dirty?: boolean
}

interface Props {
  report: { initiatives: ViewCatalog }
  current: Selection
  views: SavedView[]
  cancel(): void
  apply(selection: Selection): Promise<void>
  save(scope: ViewScope, previous?: SavedView): Promise<SavedView>
  remove(view: SavedView): Promise<void>
}

export function Editor({ report, current, views, cancel, apply, save, remove }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  const catalog = report.initiatives.filter(item => item.epics.length)
  const sequence = (scope: ViewScope) => [...new Set([...scope.groups, ...catalog].map(group => group.id))]
  const [order, setOrder] = useState(() => sequence(current.scope))
  const [draft, setDraft] = useState(current)
  const { scope, saved } = draft
  const [name, setName] = useState(saved?.name ?? '')
  const [expanded, setExpanded] = useState<string[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  function select(next: Selection) {
    setDraft(next)
    setOrder(sequence(next.scope))
    setName(next.saved?.name ?? '')
    setError('')
  }
  function edit(change: Partial<ViewScope>) {
    setDraft({ ...draft, scope: { ...scope, ...change }, dirty: true })
    setError('')
  }
  function choose(id: string, epics: ViewGroup['epics']) {
    const groups = scope.groups.filter(group => group.id !== id)
    if (epics.length) groups.push({ id, epics })
    edit({ groups: groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) })
  }
  const rows = order.flatMap(id => catalog.filter(item => item.id === id))
  function move(index: number, direction: number) {
    const ids = rows.map(row => row.id)
    ids.splice(index + direction, 0, ...ids.splice(index, 1))
    setOrder(ids)
    edit({ groups: [...scope.groups].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)) })
  }
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() }
    catch (e) { setError(e instanceof Error ? e.message : 'View unavailable.') }
    finally { setBusy(false) }
  }
  function persist(previous?: SavedView) {
    if (!name.trim()) return setError('Enter a view name.')
    void run(async () => {
      const view = await save({ ...scope, name: name.trim() }, previous)
      select({ scope: view, saved: view })
    })
  }
  const missing = scope.groups.reduce((total, group) => {
    const available = catalog.find(row => row.id === group.id)?.epics ?? []
    return total + (group.epics === 'all' ? Number(!available.length)
      : group.epics.filter(id => !available.some(epic => epic.id === id)).length)
  }, 0)
  const empty = !scope.groups.some(group => catalog.some(row => row.id === group.id &&
    row.epics.some(epic => group.epics === 'all' || group.epics.includes(epic.id))))
  const saveLabel = !saved ? 'Save view' : name.trim() !== saved.name && !draft.dirty ? 'Rename' : 'Update view'
  return <dialog ref={dialog} className="ev-editor" aria-labelledby="ev-title"
    onClick={event => {
      if (busy || event.target !== event.currentTarget) return
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) cancel()
    }}
    onCancel={event => { event.preventDefault(); if (!busy) cancel() }}>
    <fieldset disabled={busy}>
      <div className="ev-line ev-head">Presentation settings<button aria-label="Close" onClick={cancel}><SymbolIcon icon="close" size={18}/></button></div>
      <h2 id="ev-title">Choose initiatives</h2>
      <div className="ev-actions">{[...presets(report), ...views].map(view =>
        <button key={view.name} aria-pressed={!draft.dirty && scope.name === view.name}
          onClick={() => select({ scope: view, saved: views.find(item => item.name === view.name) })}>{view.name}</button>)}</div>
      <div className="ev-line ev-settings">
        <label>Show through <select value={scope.depth} onChange={event => edit({ depth: event.target.value as ViewScope['depth'] })}>
          <option value="initiative">Initiatives</option><option value="epic">Epics</option><option value="task">Tasks</option>
        </select></label>
        <label><input type="checkbox" checked={scope.trend} onChange={() => edit({ trend: !scope.trend })}/>Weekly chart</label>
      </div>
      <div className="ev-line ev-count"><b>{rows.filter(row => scope.groups.some(g => g.id === row.id)).length} of {rows.length} initiatives</b>
        <button onClick={() => edit({ groups: [] })}>Clear all</button></div>
      {rows.map(({ id, name: title, epics }, index) => {
        const selection = scope.groups.find(group => group.id === id)?.epics ?? []
        const all = selection === 'all'
        const open = expanded.includes(id)
        return <section key={id}>
          <div className="ev-line">
            <div className="ev-order">{[-1, 1].map(dir =>
              <button key={dir} aria-label={`Move ${title} ${dir < 0 ? 'up' : 'down'}`}
                disabled={!rows[index + dir]} onClick={() => move(index, dir)}>
                <SymbolIcon icon="down" size={17}/>
              </button>)}</div>
            <label><input type="checkbox" checked={all} ref={el => { if (el) el.indeterminate = !all && selection.length > 0 }}
              onChange={event => choose(id, event.target.checked ? 'all' : [])}/>{title}</label>
            <button aria-expanded={open} onClick={() => setExpanded(open ? expanded.filter(key => key !== id) : [...expanded, id])}>
              {epics.length} {epics.length === 1 ? 'epic' : 'epics'} <SymbolIcon icon={open ? 'down' : 'right'} size={15}/></button>
          </div>
          {open && epics.map(epic => <label key={epic.id}>
            <input type="checkbox" checked={all || selection.includes(epic.id)} onChange={event => {
              const keys = all ? epics.map(e => e.id) : selection
              const next = event.target.checked ? [...keys, epic.id] : keys.filter(key => key !== epic.id)
              choose(id, epics.every(e => next.includes(e.id)) ? 'all' : next)
            }}/>{epic.title}<small>{epic.key}</small>
          </label>)}
        </section>
      })}
      <div className="ev-foot">
        <div className="ev-actions">
          <input aria-label="View name" placeholder="Optional view name" value={name} onChange={e => setName(e.target.value)}/>
          <button disabled={empty} onClick={() => persist(saved)}>{saveLabel}</button>
          {saved && <>
            <button className="ev-secondary" aria-label="Save copy" title="Save copy" disabled={empty} onClick={() => persist()}>
              <SymbolIcon icon="copy" size={17}/><span>Save copy</span>
            </button>
            <button className="ev-secondary ev-delete" aria-label="Delete view" title="Delete view" onClick={() => {
              if (window.confirm(`Delete “${saved.name}”?`)) void run(async () => {
                await remove(saved)
                select({ scope: presets(report)[0]! })
              })
            }}><SymbolIcon icon="delete" size={17}/><span>Delete view</span></button>
          </>}
          <button className="ev-primary" disabled={empty} onClick={() => run(() => apply(draft))}>Apply</button>
        </div>
        {missing > 0 && <div role="status">{missing} unavailable</div>}
        {error && <div role="alert">{error}</div>}
      </div>
    </fieldset>
  </dialog>
}
