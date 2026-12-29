// GET /api/executive-report returns this complete snapshot in the application envelope.
export const reportBuckets = {
  Done: 'done',
  'Ready for Review': 'review',
  'Waiting for Prod Release': 'review',
  'Verify in Prod': 'review',
  'In Progress': 'inProgress',
  'Waiting For': 'inProgress',
  Decision: 'inProgress',
  Queued: 'notStarted',
  'To Do': 'notStarted',
  Backlog: 'notStarted',
} as const

export type ReportStatus = keyof typeof reportBuckets
export type ReportBucket = typeof reportBuckets[ReportStatus]

export const labels: Record<ReportBucket, string> = {
  done: 'Done', review: 'Review', inProgress: 'In Progress', notStarted: 'Not Started',
}
export interface ReportIssue {
  id: string
  key: string
  title: string
  url: string
}

export interface ReportTask extends ReportIssue {
  parentId: string | null
  status: ReportStatus
  bucket: ReportBucket
  owner: string | null
  updatedAt: string | null
  checkIn: string | null
  resolvedAt: string | null
  dependency: string | null
}

export interface ReportMetrics {
  counts: Record<ReportBucket, number>
  total: number
  covered: number
  percentage: number | null
  days: { date: string; taskIds: string[] }[]
  previous: number
  latest: number
  delta: number
  historyIncomplete: boolean
}

export interface ReportEpic extends ReportIssue {
  mapping: 'label' | 'explicit'
  tasks: ReportTask[]
  metrics: ReportMetrics
}

export interface InitiativeInfo {
  id: string
  name: string
  purpose: string
  icon: string
  executive: boolean
  product: boolean
}

export interface ReportInitiative extends InitiativeInfo {
  epics: ReportEpic[]
  metrics: ReportMetrics
  sentence: string
  supportingIds: string[]
  update?: { revision: string; kind: 'computed' | 'draft' | 'owner'; pending?: boolean }
}

export interface Ungrouped {
  openCount: number
  noEpic: ReportTask[]
  epics: (ReportIssue & { reason: 'unmapped' | 'closed' | 'conflict'; tasks: ReportTask[] })[]
}

export interface ExecutiveReport {
  brand?: { name: string; logoUrl: string }
  snapshotId: string
  siteId: string
  projectId: string
  registryRevision: string
  observedAt: string
  /** Eastern calendar date, YYYY-MM-DD. */
  asOf: string
  stale: boolean
  warnings: string[]
  initiatives: ReportInitiative[]
  ungrouped?: Ungrouped
}

const eastern = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' })
export function easternDate(instant: string) {
  return eastern.format(new Date(instant))
}

export function reportMetrics(tasks: ReportTask[], asOf: string): ReportMetrics {
  // Step through calendar labels in UTC. Eastern days can be 23 or 25 hours long.
  const days = Array.from({ length: 14 }, (_, i) => {
    const day = new Date(asOf)
    day.setUTCDate(day.getUTCDate() + i - 13)
    return { date: day.toISOString().slice(0, 10), taskIds: [] as string[] }
  })
  const counts = { done: 0, review: 0, inProgress: 0, notStarted: 0 }
  let historyIncomplete = false
  for (const task of tasks) {
    counts[task.bucket]++
    if (task.bucket !== 'done') continue
    if (!task.resolvedAt || !Number.isFinite(Date.parse(task.resolvedAt))) {
      historyIncomplete = true
      continue
    }
    const date = easternDate(task.resolvedAt)
    days.find(day => day.date === date)?.taskIds.push(task.id)
  }
  const previous = days.slice(0, 7).flatMap(day => day.taskIds).length
  const latest = days.slice(7).flatMap(day => day.taskIds).length
  const total = tasks.length
  const covered = counts.done + counts.review
  return { counts, total, covered, percentage: total ? Math.round(100 * covered / total) : null,
    days, previous, latest, delta: latest - previous, historyIncomplete }
}

// Rebuild all evidence after narrowing a selection. Never spread an unscoped report.
export function reportInitiative(info: InitiativeInfo, epics: ReportEpic[], asOf: string): ReportInitiative {
  const { id, name, purpose, icon, executive, product } = info
  const tasks = epics.flatMap(epic => epic.tasks)
  const metrics = reportMetrics(tasks, asOf)
  const { latest, previous, delta, counts, total, historyIncomplete } = metrics
  let sentence: string
  let supportingIds: string[]
  if (!historyIncomplete && (latest || previous)) {
    const comparison = delta ? (delta > 0 ? 'up from' : 'down from') : 'unchanged from'
    sentence = `The team completed ${latest} task${latest === 1 ? '' : 's'} in the last seven days, ${comparison} ${previous} the week before.`
    supportingIds = metrics.days.flatMap(day => day.taskIds)
  } else if (counts.review) {
    sentence = counts.review === 1 ? 'One task is in the Review stage.' : `${counts.review} tasks are in the Review stage.`
    supportingIds = tasks.filter(task => task.bucket === 'review').map(task => task.id)
  } else {
    sentence = total ? `${counts.done} of ${total} task${total === 1 ? '' : 's'} completed.` : 'There are no tasks.'
    supportingIds = tasks.map(task => task.id)
  }
  return { id, name, purpose, icon, executive, product, epics, metrics, sentence, supportingIds }
}
