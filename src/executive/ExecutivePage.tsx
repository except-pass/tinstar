import { snapshotTime } from './views/Summary'
import { epicCount as countEpics, type ViewCatalog } from '../shared/executiveViews'
import { useState, type ReactNode } from 'react'
import type { ExecutiveReport } from '../shared/executiveReport'
import { count, displayDate } from './Progress'
import { InitiativeCard } from './InitiativeCard'
import { Ungrouped, type RegistryWriter } from './Ungrouped'
import { SymbolIcon } from './Artwork'
import { Panel } from './Panel'
import './executive.css'

export type Depth = 'initiative' | 'epic' | 'task'
export interface ExecutivePageProps {
  report: ExecutiveReport & { brand?: { name: string; logoUrl?: string } }
  scope: { depth: Depth; trend: boolean; name?: string }
  controls?: ReactNode
  catalog?: ViewCatalog
  onOpenInventory?(): void
  onRegistryChange?: RegistryWriter
  onPrint?: () => void
  onRefresh?: () => void
  presenting?: boolean
}

export function ExecutivePage({ report, scope, controls, presenting, catalog, onOpenInventory, onRegistryChange, onPrint, onRefresh }: ExecutivePageProps) {
  const [about, setAbout] = useState(false)
  const groups = report.initiatives.filter(group => countEpics(group))
  const epicCount = groups.reduce((sum, group) => sum + countEpics(group), 0)
  const ungrouped = !presenting && report.ungrouped
  return <div className="executive" data-presenting={presenting}>
    <header><div className="ex-wrap">
      <a href="?" aria-label="Tin Star Overview">
        {report.brand?.logoUrl && <img src={report.brand.logoUrl} width="32" height="34" alt="" />}
        {report.brand?.name || 'Tin Star'}
      </a><span>Engineering</span>
      <time dateTime={report.observedAt}><SymbolIcon icon="calendar" size={18} />Snapshot <b>{displayDate(report.asOf)}</b></time>
      {!presenting && <button className="ex-print" aria-label="Print report" title="Print report" disabled={!onPrint} onClick={onPrint}>
        <SymbolIcon icon="print" size={18} />
      </button>}
    </div></header>
    <main className="ex-wrap">
      <div className="ex-heading">
        <div><h1>{presenting && scope.name && scope.name !== 'Executive' ? scope.name : 'Executive overview'}</h1>
          {count(groups.length, 'initiative')} · {count(epicCount, 'epic')} · {count(groups.reduce((n, g) => n + g.metrics.total, 0), 'linked task')}
        </div>
        <div className="ex-actions">{controls}</div>
      </div>
      {report.stale && <p role="alert">Stale snapshot · {snapshotTime(report.observedAt)}</p>}
      {!!report.warnings.length && <p role="alert">
        {presenting ? 'Snapshot contains data warnings.' : report.warnings.join(' ')}
      </p>}
      {ungrouped && <Ungrouped onOpen={onOpenInventory} inventory={ungrouped} catalog={catalog ?? report.initiatives} write={onRegistryChange} />}
      <div className="ex-cards">{groups.map(group => <InitiativeCard group={group} scope={scope} key={[group.id, scope.depth, scope.trend, presenting].join(':')} />)}</div>
      {!groups.length && !report.warnings.length && <p>No initiatives in this view.</p>}
      {!presenting && <footer>
        <button onClick={() => setAbout(true)}>ⓘ About the data</button>
        {onRefresh && <button onClick={onRefresh}>Refresh report</button>}
        {about && <Panel title="About this snapshot" context={snapshotTime(report.observedAt)} close={() => setAbout(false)}>
          <p>Done + Review counts linked tasks completed or awaiting review, release or production checks. Each task counts once. Canceled tasks are excluded.</p>
          <p>Done in 7 days compares two weeks by Jira resolution date in Eastern time. Select a week to see its tasks.</p>
          <p>Task filters leave both totals unchanged.</p>
        </Panel>}
      </footer>}
    </main>
  </div>
}
