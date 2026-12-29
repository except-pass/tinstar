import { reportInitiative, type ExecutiveReport, type ReportMetrics } from '../../shared/executiveReport'
import type { ViewScope, ViewResult } from '../../shared/executiveViews'

function summaryMetrics(metrics: ReportMetrics) {
  return { ...metrics, days: metrics.days.map(day => ({ date: day.date, count: day.taskIds.length, taskIds: [] })) }
}

export function projectView(source: ExecutiveReport, scope: ViewScope, presenting: boolean): ViewResult {
  const { siteId, projectId, registryRevision, snapshotId, observedAt, asOf, stale } = source
  let unavailable = 0
  const initiatives = scope.groups.flatMap(({ id, epics }) => {
    const group = source.initiatives.find(item => item.id === id)
    const included = group?.epics.filter(epic => epics === 'all' || epics.includes(epic.id)) ?? []
    unavailable += epics === 'all' ? Number(!included.length) : epics.length - included.length
    if (!group || !included.length) return []
    const result = reportInitiative(group, included, asOf)
    if (scope.depth !== 'task') {
      const tasks = new Set(result.supportingIds)
      const supportingIds = scope.depth === 'initiative' ? [id]
        : included.filter(epic => epic.tasks.some(task => tasks.has(task.id))).map(epic => epic.id)
      return [{ ...result, supportingIds, metrics: summaryMetrics(result.metrics), epicCount: included.length,
        epics: scope.depth === 'initiative' ? [] : included.map(epic => ({
          ...epic, metrics: summaryMetrics(epic.metrics), tasks: [],
        })) }]
    }
    return [result]
  })
  return { unavailable, report: {
    siteId, projectId, registryRevision, snapshotId, observedAt, asOf, stale, initiatives,
    ...(source.brand && { brand: { name: source.brand.name, logoUrl: source.brand.logoUrl } }),
    warnings: stale ? ['Showing the last complete report.'] : [],
    ...(!presenting && { ungrouped: source.ungrouped }),
  } }
}
