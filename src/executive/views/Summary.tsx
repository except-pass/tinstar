import { useEffect, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import type { ExecutiveReport } from '../../shared/executiveReport'
import { epicCount, type ViewScope } from '../../shared/executiveViews'
import { ReportHeader } from '../ReportHeader'
import { count } from '../Progress'
import { InitiativeCard } from '../InitiativeCard'

export function snapshotTime(instant: string) {
  return new Date(instant).toLocaleString('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }) + ' Eastern'
}

// The print tree has only collapsed cards. It never mounts a task, link, note or source panel.
export function Summary({ report, scope }: { report: ExecutiveReport; scope: ViewScope }) {
  const [printing, setPrinting] = useState(false)
  useEffect(() => {
    const before = () => flushSync(() => setPrinting(true))
    const after = () => setPrinting(false)
    window.addEventListener('beforeprint', before)
    window.addEventListener('afterprint', after)
    return () => {
      window.removeEventListener('beforeprint', before)
      window.removeEventListener('afterprint', after)
    }
  }, [])
  if (!printing) return null
  return createPortal(<div className="executive ev-paper">
    <ReportHeader report={report} paper />
    <h1>Executive overview{scope.name !== 'Executive' && ' · ' + scope.name}</h1>
    <p>{report.stale && 'Stale snapshot · '}{snapshotTime(report.observedAt)} · {count(report.initiatives.length, 'initiative')} · {count(report.initiatives.reduce((sum, group) => sum + epicCount(group), 0), 'epic')} · Through {scope.depth} level</p>
    {report.initiatives.map(group => <InitiativeCard key={group.id} group={group}
      scope={{ depth: 'initiative', trend: scope.trend }} />)}
  </div>, document.body)
}
