import { useState, type FormEvent } from 'react'
import type { ViewCatalog } from '../shared/executiveViews'
import type { ReportTask, Ungrouped as Inventory } from '../shared/executiveReport'
import { Badge, issueMatches, Panel, taskMatches } from './Panel'
import { count } from './Progress'
import { SymbolIcon } from './Artwork'

export type RegistryChange =
  | { op: 'map'; epicId: string; initiativeId: string }
  | { op: 'unmap'; epicId: string }
  | { op: 'create'; name: string; purpose: string; icon: string }
  | { op: 'rename'; initiativeId: string; name: string }

export type RegistryWriter = (change: RegistryChange) => Promise<void>

function Assignment({ epicId, catalog, original, save }: {
  epicId: string
  catalog: ViewCatalog
  original?: string
  save: RegistryWriter
}) {
  const [value, setValue] = useState(original ?? '')
  return <form onSubmit={event => {
    event.preventDefault()
    void save(value ? { op: 'map', epicId, initiativeId: value } : { op: 'unmap', epicId })
  }}>
    <select value={value} onChange={event => setValue(event.target.value)} aria-label="Initiative for whole epic">
      <option value="">Ungrouped</option>
      {catalog.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select>
    <button disabled={value === (original ?? '')}>{value ? 'Assign epic' : 'Unmap epic'}</button>
  </form>
}

function Registry({ catalog, save }: { catalog: ViewCatalog; save: RegistryWriter }) {
  const [id, setId] = useState('')
  const group = catalog.find(item => item.id === id)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const name = String(fields.get('name')).trim()
    if (name) void save(group ? { op: 'rename', name, initiativeId: group.id }
      : { op: 'create', name, purpose: String(fields.get('purpose')).trim(), icon: 'layers' })
  }
  return <>
    <select aria-label="Manage initiative" value={id} onChange={event => setId(event.target.value)}>
      <option value="">New initiative</option>
      {catalog.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select>
    <form key={id} onSubmit={submit}>
      <input required pattern=".*\S.*" name="name" aria-label="Initiative name" placeholder="Initiative name" defaultValue={group?.name} />
      {!group && <input name="purpose" aria-label="Purpose" placeholder="Purpose" />}
      <button>{group ? 'Rename' : 'Create initiative'}</button>
    </form>
    {group?.epics.map(epic => <details key={epic.id}>
      <summary>{epic.key} · {epic.title}</summary>
      {epic.mapping === 'label' ? 'Assigned by Jira label' : <>
        Assigned explicitly
        <Assignment epicId={epic.id} original={group.id} catalog={catalog} save={save} />
      </>}
    </details>)}
  </>
}

function OpenTasks({ tasks }: { tasks: ReportTask[] }) {
  return tasks.map(task => <a className="ex-open-task" key={task.id} href={task.url} target="_blank" rel="noreferrer">
    <span><small>{task.key}</small>{task.title}</span><Badge task={task} />
  </a>)
}

const reasons = { unmapped: 'Unmapped', closed: 'Closed epic', conflict: 'Conflicting assignments' }

export function Ungrouped({ inventory, catalog, write, onOpen }: {
  inventory: Inventory
  catalog: ViewCatalog
  write?: RegistryWriter
  onOpen?(): void
}) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState('tasks')
  const [search, setSearch] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const { openCount, noEpic, epics } = inventory
  const query = search.toLowerCase().trim()
  const matches = noEpic.filter(task => taskMatches(task, query))
  const groups = epics.map(epic => ({
    ...epic,
    tasks: issueMatches(epic, query) ? epic.tasks : epic.tasks.filter(task => taskMatches(task, query)),
  })).filter(epic => epic.tasks.length || issueMatches(epic, query))
  async function save(change: RegistryChange) {
    if (!write) return
    setSaving(true)
    setNotice('')
    try {
      await write(change)
      setNotice('Reporting map updated.')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not update the reporting map.')
    } finally {
      setSaving(false)
    }
  }
  const tabs: [string, string][] = [
    ['tasks', 'No epic · ' + noEpic.length],
    ['epics', 'Unmapped epics · ' + epics.length],
  ]
  if (write) tabs.push(['manage', 'Manage initiatives'])
  return <>
    <button className="ex-strip" onClick={() => { onOpen?.(); setOpen(true); setSearch(''); setTab('tasks'); setNotice('') }}>
      <SymbolIcon icon="layers" size={19} /><strong>Ungrouped</strong> <b>{openCount} open</b> <span>{noEpic.length} without an epic</span>
      <span>{openCount - noEpic.length} in {count(epics.length, 'unmapped epic')}</span>
      <em>View tasks</em> <SymbolIcon icon="right" size={16} />
    </button>
    {open && <Panel context="All initiatives" title="Ungrouped" close={() => setOpen(false)}>
      <p>These open tasks have no initiative. Changing your presentation filters won’t change this list.</p>
      <div className="ex-filters">{tabs.map(([key, label]) =>
        <button key={key} aria-pressed={tab === key} onClick={() => { setTab(key); setSearch(''); setNotice('') }}>{label}</button>)}</div>
      <div role="status">{notice}</div>
      <fieldset disabled={saving}>
        {tab === 'manage' ? <Registry catalog={catalog} save={save} /> : <>
          <input type="search" aria-label="Search ungrouped work" placeholder="Find a task or epic"
            value={search} onChange={event => setSearch(event.target.value)} />
          <p role="status">{count(tab === 'tasks' ? matches.length : groups.reduce((n, e) => n + e.tasks.length, 0), 'open task')}</p>
          {tab === 'tasks' ? <OpenTasks tasks={matches} /> : groups.map(epic =>
            <details key={epic.id} open={query ? true : undefined}>
              <summary>{epic.title} ({epic.tasks.length})</summary>
              <a href={epic.url} target="_blank" rel="noreferrer">Open {epic.key} in Jira</a> · {reasons[epic.reason]}
              {write && epic.reason === 'unmapped' && <Assignment epicId={epic.id} catalog={catalog} save={save} />}
              <OpenTasks tasks={epic.tasks} />
            </details>)}
          {!(tab === 'tasks' ? matches.length : groups.length) && <p>No matching work.</p>}
        </>}
      </fieldset>
    </Panel>}
  </>
}
