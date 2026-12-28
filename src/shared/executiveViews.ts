import type { ExecutiveReport, ReportInitiative, ReportMetrics } from './executiveReport'

export type ViewGroup = { id: string; epics: 'all' | string[] }
export interface ViewScope {
  name: string
  groups: ViewGroup[]
  depth: 'initiative' | 'epic' | 'task'
  trend: boolean
}
export interface SavedView extends ViewScope { id: string; revision: number }
export type ViewCatalog = Array<Pick<ReportInitiative, 'id' | 'name' | 'executive' | 'product'> & {
  epics: Array<Pick<ReportInitiative['epics'][number], 'id' | 'key' | 'title' | 'mapping'>>
}>
export interface ViewResult {
  view?: SavedView
  scope?: ViewScope
  report: ExecutiveReport
  unavailable: number
}

export const presetNames = ['Executive', 'Product', 'All initiatives'] as const

export function presets(report: { initiatives: ViewCatalog }): ViewScope[] {
  return presetNames.map(name => ({
    name, depth: 'task', trend: true,
    groups: report.initiatives.filter(group => group.epics.length &&
      (name === 'Executive' ? group.executive : name === 'Product' ? group.product : true))
      .map(({ id }) => ({ id, epics: 'all' })),
  }))
}

// Shallow server projections retain counts for labels and bars, without child identities.
export function epicCount(group: ReportInitiative & { epicCount?: number }) {
  return group.epicCount ?? group.epics.length
}

export function dayCount(day: ReportMetrics['days'][number] & { count?: number }) {
  return day.count ?? day.taskIds.length
}
