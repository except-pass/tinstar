import { epicCount as countEpics } from '../shared/executiveViews'
import { Fragment, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ReportBucket, ReportEpic, ReportInitiative } from '../shared/executiveReport'
import { Landscape, SymbolIcon } from './Artwork'
import { buckets, count, labels, Legend, Stack, weekLabel, Weeks } from './Progress'
import { TaskList } from './TaskList'
import type { ExecutivePageProps } from './ExecutivePage'

function EpicRow({ epic, toggle, expanded, icon }: {
  epic: ReportEpic
  toggle?: () => void
  expanded: boolean
  icon: string
}) {
  const { metrics } = epic
  return <button className="ex-epic" disabled={!toggle} aria-expanded={expanded} onClick={toggle}>
    <span><SymbolIcon icon={icon} /><span>{epic.title}<small>{epic.key}</small></span></span>
    <span>
      {!!metrics.total && <span><b>{metrics.percentage}%</b><small>{metrics.covered} of {metrics.total}</small></span>}
      <Stack metrics={metrics} />
    </span>
    {buckets.map(key => <span key={key}><span className="ex-badge" data-bucket={key}>
      {metrics.total ? metrics.counts[key] : '—'} <span>{labels[key]}</span>
    </span></span>)}
    {toggle && <span aria-hidden="true">{expanded ? '⌄' : '›'}</span>}
  </button>
}

type Selection = { epicId?: string; week?: number; status?: ReportBucket }

export function InitiativeCard({ group, scope }: { group: ReportInitiative; scope: ExecutivePageProps['scope'] }) {
  const { metrics, epics } = group
  const [open, setOpen] = useState(false)
  const [selection, setSelection] = useState<Selection>()
  const id = useId()
  const card = useRef<HTMLElement>(null)
  const find = useRef(false)
  useLayoutEffect(() => {
    if (!open || !card.current) return
    const target = card.current.querySelector('button.ex-epic[aria-expanded=true]') ?? card.current
    const top = target.getBoundingClientRect().top
    if (top < 0 || top > window.innerHeight / 2) target.scrollIntoView({ block: 'start' })
    if (find.current) {
      card.current.querySelector<HTMLInputElement>('input[type=search]')?.focus()
      find.current = false
    }
  }, [open, selection?.epicId, selection?.week, !!selection])
  const tasks = scope.depth === 'task'
  const epic = epics.find(e => e.id === selection?.epicId)
  const global = tasks && selection && !selection.epicId
  const week = selection?.week
  function show(next?: Selection) {
    setOpen(true)
    setSelection(next)
  }
  const list = tasks && selection && <TaskList key={selection.epicId ?? week ?? 'all'} group={group}
    filter={{ epic, week, status: selection.status }} onStatus={status => show({ ...selection, status })} />
  return <section className="ex-card" ref={card}>
    <div className="ex-hero" data-chart={scope.trend}>
      {(group.icon === 'power' || group.icon === 'grid') && <Landscape />}
      <button className="ex-title" disabled={scope.depth === 'initiative'} aria-expanded={open} aria-controls={id}
        onClick={() => { setOpen(!open); setSelection(undefined) }}>
        <SymbolIcon icon={group.icon} />
        {group.name} <small>{count(countEpics(group), 'epic')}</small>{scope.depth !== 'initiative' && <span><SymbolIcon icon="down" size={18} /></span>}
      </button>
      <div>
        <div className="ex-readout">
          {metrics.total > 0 && <div><strong>{metrics.percentage}%</strong><span>Done + Review<small>{metrics.covered} of {count(metrics.total, 'task')}</small></span></div>}
          <Stack metrics={metrics} />
        </div>
        <Legend metrics={metrics} active={global ? selection.status : undefined} select={tasks ? status => show({ status }) : undefined} />
      </div>
      {scope.trend && <Weeks metrics={metrics} active={week} select={tasks ? week => show({ week }) : undefined} />}
      <p>{group.sentence}</p>
    </div>
    <div hidden={!open} id={id}>
      {open && scope.depth !== 'initiative' && <>
        <div className="ex-tools ex-between">
          <h2>{week !== undefined ? 'Done · ' + weekLabel(metrics.days.slice(week * 7)) : global ? group.name + ' tasks' : count(countEpics(group), 'epic')}</h2>
          {tasks && <button onClick={() => { find.current = !global; show(global ? undefined : {}) }}>{global ? 'Show epics' : 'Find a task'}</button>}
        </div>
        {global ? list : <>
          <div className="ex-epic ex-head" aria-hidden="true"><span>Epic</span><span>Done + Review</span>
            {buckets.map(key => <span key={key}>{labels[key]}</span>)}
          </div>
          {epics.map(item => <Fragment key={item.id}>
            <EpicRow epic={item} icon={group.icon} expanded={item === epic}
              toggle={tasks ? () => show(item === epic ? undefined : { epicId: item.id }) : undefined} />
            {item === epic && list}
          </Fragment>)}
        </>}
      </>}
    </div>
  </section>
}
