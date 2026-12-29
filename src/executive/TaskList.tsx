import { useState } from 'react'
import { labels, type ReportBucket, type ReportEpic, type ReportInitiative, type ReportMetrics } from '../shared/executiveReport'
import { Badge, IssueLink, issueMatches, Panel, taskMatches } from './Panel'
import { buckets, count, displayDate, Legend, Stack } from './Progress'

function Rollup({ name, metrics }: { name: string; metrics: ReportMetrics }) {
  return <div className="ex-roll">
    <div>{name}<strong>{metrics.percentage}%</strong></div>
    <small>{metrics.covered} of {metrics.total} Done + Review</small>
    <Stack metrics={metrics} />
    <Legend metrics={metrics} />
  </div>
}

export interface TaskFilter {
  epic?: ReportEpic
  status?: ReportBucket
  week?: number
}

export function TaskList({ group, filter, onStatus }: {
  group: ReportInitiative
  filter: TaskFilter
  onStatus: (status?: ReportBucket) => void
}) {
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string>()
  const { epic, status, week } = filter
  const metrics = (epic ?? group).metrics
  const query = search.trim().toLowerCase()
  const all = (epic ? [epic] : group.epics).flatMap(parent => parent.tasks.map(task => ({ task, parent })))
  const days = week === undefined ? [] : metrics.days.slice(week * 7, week * 7 + 7)
  const dates = new Map(days.flatMap(day => day.taskIds.map(id => [id, day.date] as const)))
  const rows = all.filter(({ task, parent }) =>
    (week === undefined || dates.has(task.id)) && (!status || task.bucket === status)
    && (taskMatches(task, query) || issueMatches(parent, query)))
  if (week !== undefined) rows.sort((a, b) => dates.get(b.task.id)!.localeCompare(dates.get(a.task.id)!))
  const index = rows.findIndex(row => row.task.id === selected)
  const current = rows[index]
  const task = current?.task
  return <div className="ex-list">
    {epic && <div className="ex-between"><span>{group.purpose}</span><IssueLink issue={epic} /></div>}
    <div className="ex-between">
      {week === undefined && <div className="ex-filters">
        <button aria-pressed={!status} onClick={() => onStatus()}>All tasks {metrics.total}</button>
        {buckets.map(key => <button key={key} aria-pressed={status === key} onClick={() => onStatus(key)}>
          {labels[key]} {metrics.counts[key]}
        </button>)}
      </div>}
      <input type="search" value={search} onChange={event => setSearch(event.target.value)}
        aria-label="Search tasks" placeholder="Task, ID or owner" />
    </div>
    <div className="ex-between"><small role="status">{count(rows.length, 'task')}</small>{!!rows.length && <small>Select a task for details</small>}</div>
    <div className="ex-results">
      {rows.map(({ task, parent }) => <button key={task.id} className="ex-task" onClick={() => setSelected(task.id)}>
        <small>{task.key}</small><span>{task.title}
          {!epic && <small>{week !== undefined && displayDate(dates.get(task.id)!, false) + ' · '}{parent.title}</small>}
        </span><Badge task={task} /><span aria-hidden="true">›</span>
      </button>)}
      {!rows.length && <p>{week !== undefined && !dates.size ? 'No tasks were completed this week.' : 'No tasks match this filter.'}</p>}
    </div>
    {task && <Panel context={group.name + ' / ' + current.parent.key + ' / ' + task.key} title={task.title} close={() => setSelected(undefined)}>
      <div className="ex-between"><Badge task={task} /><IssueLink issue={task} /></div>
      {task.dependency && <p><b>Dependency</b><br />{task.dependency}</p>}
      <dl>
        <div><dt>Owner</dt><dd>{task.owner || 'Unassigned'}</dd></div>
        <div><dt>Updated</dt><dd>{task.updatedAt ? displayDate(task.updatedAt) : 'Unknown'}</dd></div>
        {task.checkIn && task.bucket !== 'done' && <div><dt>Next check-in</dt><dd>{displayDate(task.checkIn)}</dd></div>}
        {task.resolvedAt && <div><dt>Resolved</dt><dd>{displayDate(task.resolvedAt)}</dd></div>}
      </dl>
      <div className="ex-results">
        <Rollup name={current.parent.title} metrics={current.parent.metrics} />
        <Rollup name={group.name} metrics={group.metrics} />
      </div>
      <div className="ex-between">
        <button disabled={!index} onClick={() => setSelected(rows[index - 1]?.task.id)}>Previous</button>
        <small>{index + 1} of {rows.length}</small>
        <button disabled={index === rows.length - 1} onClick={() => setSelected(rows[index + 1]?.task.id)}>Next task</button>
      </div>
    </Panel>}
  </div>
}
