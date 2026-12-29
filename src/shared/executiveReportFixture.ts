import { reportBuckets, reportInitiative, reportMetrics, type ExecutiveReport, type ReportEpic,
  type ReportStatus, type ReportTask } from './executiveReport'

const observedAt = '2031-03-14T18:00:00Z'
const asOf = '2031-03-14'
const names = ['Orchard', 'Pottery', 'Textiles', 'Glassworks', 'Apiary', 'Herbarium',
  'Greenhouse', 'Mill', 'Bakery', 'Bindery', 'Annex']
const resolutions = ['2031-03-09T04:59:59Z', '2031-03-09T05:00:00Z',
  '2031-03-09T06:59:59Z', '2031-03-09T07:00:00Z', '2031-03-04T12:00:00Z']

function issue(id: string, title: string) {
  const key = 'DEMO-' + id
  return { id, title, key, url: 'https://board.example/browse/' + key }
}

function task(id: string, parentId: string | null, status: ReportStatus, resolvedAt: string | null = null): ReportTask {
  return { ...issue(id, 'Inspect sample batch ' + id), parentId, status, bucket: reportBuckets[status],
    owner: 'Demo curator', updatedAt: observedAt, checkIn: null, resolvedAt,
    dependency: status === 'Waiting For' ? 'Awaiting samples' : null }
}

const statuses = Object.keys(reportBuckets) as ReportStatus[]
function epic(index: number, part: number): ReportEpic {
  const id = String(9000 + index * 10 + part)
  const tasks = part === 2 ? [] : statuses.slice(part + (index % 5)).map((status, i) =>
    task(id + '7' + i, id, status, status === 'Done' ? resolutions[0]! : null))
  if (!index && !part) {
    resolutions.slice(1).forEach((date, i) => tasks.push(task(id + '8' + i, id, 'Done', date)))
  }
  return { ...issue(id, names[index] + ' collection ' + (part + 1)), tasks,
    mapping: index ? 'explicit' : 'label', metrics: reportMetrics(tasks, asOf) }
}

export const executiveReportFixture: ExecutiveReport = {
  brand: { name: 'Fernwick Collections', logoUrl: 'https://fernwick.example/logo.svg' },
  siteId: 'demo-site', projectId: 'demo-project', registryRevision: 'demo-revision',
  snapshotId: 'demo-observation', observedAt, asOf, stale: false, warnings: [],
  initiatives: names.map((name, index) => reportInitiative({
    id: name.toLowerCase(), name, icon: 'box', purpose: 'Catalog the ' + name.toLowerCase() + ' collection.',
    executive: index < 4, product: index !== 3 && index < 9,
  }, index === names.length - 1 ? [] : index ? [epic(index, 0)] : [epic(0, 0), epic(0, 1), epic(0, 2)], asOf)),
  ungrouped: {
    openCount: 3, noEpic: [task('99001', null, 'Queued'), task('99002', null, 'Decision')],
    epics: [
      { ...issue('99003', 'Gallery'), reason: 'unmapped', tasks: [task('99004', '99003', 'Backlog')] },
      { ...issue('99005', 'Studio'), reason: 'unmapped', tasks: [] },
    ],
  },
}

export const staleExecutiveReportFixture: ExecutiveReport = {
  ...executiveReportFixture, stale: true, warnings: ['Board read interrupted. Showing the last complete report.'],
}

// Raw inputs include excluded work so replays can verify the projection independently.
export const fixtureTasks = [
  ...executiveReportFixture.initiatives.flatMap(group => group.epics.flatMap(item => item.tasks)),
  ...executiveReportFixture.ungrouped!.noEpic,
  ...executiveReportFixture.ungrouped!.epics.flatMap(item => item.tasks),
  { ...issue('99006', 'Retired sample'), parentId: '9000', status: 'Canceled' as const },
]
