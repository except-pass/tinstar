import { snapshotTime } from './views/Summary'
import { epicCount as countEpics, type ViewCatalog } from '../shared/executiveViews'
import { useState, type ReactNode } from 'react'
import type { ExecutiveReport, ReportInitiative } from '../shared/executiveReport'
import { count } from './Progress'
import { InitiativeCard } from './InitiativeCard'
import { Ungrouped, type RegistryWriter } from './Ungrouped'
import { ReportHeader } from './ReportHeader'
import { Panel } from './Panel'
import './executive.css'

export type Depth = 'initiative' | 'epic' | 'task'
export interface ExecutivePageProps {
  report: ExecutiveReport
  scope: { depth: Depth; trend: boolean; name?: string }
  controls?: ReactNode
  catalog?: ViewCatalog
  onOpenInventory?(): void
  onRegistryChange?: RegistryWriter
  onSentence?(group: ReportInitiative, text: string): Promise<void>
  onPrint?: () => void
  onRefresh?: () => void
  presenting?: boolean
}

export function ExecutivePage({ report, scope, controls, presenting, onSentence, catalog, onOpenInventory, onRegistryChange, onPrint, onRefresh }: ExecutivePageProps) {
  const [about, setAbout] = useState(false)
  const groups = report.initiatives.filter(group => countEpics(group))
  const epicCount = groups.reduce((sum, group) => sum + countEpics(group), 0)
  const ungrouped = !presenting && report.ungrouped
  return <div className="executive" data-presenting={presenting}>
    <ReportHeader report={report} presenting={presenting} onPrint={onPrint} />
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
      <div className="ex-cards">{groups.map(group => <InitiativeCard showSources={!presenting} onSentence={onSentence} group={group} scope={scope} key={[group.id, scope.depth, scope.trend, presenting].join(':')} />)}</div>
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
