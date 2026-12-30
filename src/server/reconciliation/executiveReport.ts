import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { getConfigRoot } from '../configRoot'
import { easternDate, reportBuckets, reportInitiative, reportMetrics, type ExecutiveReport,
  type ReportEpic, type ReportIssue, type ReportStatus, type ReportTask, type Ungrouped } from '../../shared/executiveReport'

const name = z.string().trim().min(1)
export const registrySchema = z.object({
  version: z.literal(1), revision: name, siteId: name, projectId: name,
  brand: z.object({ name, logoUrl: name }).passthrough().optional(),
  // Array order is the default display order. Edit the private file to remap whole epics.
  initiatives: z.array(z.object({
    id: name, name, purpose: z.string(), icon: name, executive: z.boolean(), product: z.boolean(),
    labels: z.array(name), epicIds: z.array(name),
  }).passthrough()),
}).passthrough().superRefine(({ initiatives }, ctx) => {
  const ids = new Set<string>()
  for (const group of initiatives) {
    if (ids.has(group.id)) ctx.addIssue({ code: 'custom', message: 'Duplicate initiative ID' })
    ids.add(group.id)
  }
})
export type ReportRegistry = z.infer<typeof registrySchema>

export class ReportUnavailable extends Error {}

export const registryPath = () => join(getConfigRoot(), 'executive-report.json')

export function readRegistry(): ReportRegistry {
  try {
    return registrySchema.parse(JSON.parse(readFileSync(registryPath(), 'utf8')))
  } catch {
    throw new ReportUnavailable('Reporting registry is missing or invalid.')
  }
}

export interface InventoryIssue extends ReportIssue {
  kind: 'Task' | 'Epic'
  parentId: string | null
  labels: string[]
  status: string
  resolvedAt: string | null
  owner: string | null
  updatedAt: string
  checkIn: string | null
  dependency: string | null
}

export interface ReportInventory {
  siteId: string
  projectId: string
  observedAt: string
  issues: InventoryIssue[]
}

export function inventoryProblem(issues: InventoryIssue[]): string | undefined {
  const epics = new Set<string>()
  for (const row of issues) {
    if (row.kind === 'Epic') epics.add(row.id)
    if (row.status !== 'Canceled' && !Object.hasOwn(reportBuckets, row.status)) {
      return `Unknown status on ${row.key}: ${row.status}.`
    }
  }
  for (const row of issues) {
    if (row.kind === 'Task' && row.status !== 'Canceled' && row.parentId !== null && !epics.has(row.parentId)) {
      return `Parent unavailable for ${row.key}.`
    }
  }
}

function identity({ id, key, title, url }: ReportIssue) {
  return { id, key, title, url }
}

const issueOrder = new Intl.Collator('en', { numeric: true })

export function isOpenEpic(row: InventoryIssue): boolean {
  return row.kind === 'Epic' && row.status !== 'Done' && row.status !== 'Canceled'
}

export function validatedInventoryIssues(source: ReportInventory, registry: ReportRegistry): InventoryIssue[] {
  if (registry.siteId !== source.siteId || registry.projectId !== source.projectId) {
    throw new ReportUnavailable('Reporting registry belongs to a different work project.')
  }
  const issues = [...new Map(source.issues.map(row => [row.id, row])).values()]
    .sort((a, b) => issueOrder.compare(a.id, b.id))
  const problem = inventoryProblem(issues)
  if (problem) throw new ReportUnavailable(problem)
  return issues
}

export function projectReport(source: ReportInventory, registry: ReportRegistry): ExecutiveReport {
  const { siteId, projectId, observedAt } = source
  const issues = validatedInventoryIssues(source, registry)
  const asOf = easternDate(observedAt)
  const children = new Map<string, ReportTask[]>()
  const ungrouped: Ungrouped = { noEpic: [], epics: [], openCount: 0 }
  const warnings: string[] = []
  const groups = new Map(registry.initiatives.map(group => [group.id, [] as ReportEpic[]]))
  for (const row of issues) {
    if (row.kind === 'Epic') children.set(row.id, [])
  }
  for (const row of issues) {
    if (row.kind !== 'Task' || row.status === 'Canceled') continue
    const status = row.status as ReportStatus
    const { parentId, owner, checkIn, updatedAt, dependency, resolvedAt } = row
    const task = { ...identity(row), parentId, owner, checkIn, updatedAt, dependency, resolvedAt,
      status, bucket: reportBuckets[status] }
    if (parentId === null) {
      if (status !== 'Done') ungrouped.noEpic.push(task)
      continue
    }
    children.get(parentId)!.push(task)
  }
  for (const epic of issues) {
    if (epic.kind !== 'Epic') continue
    const tasks = children.get(epic.id)!
    const closed = !isOpenEpic(epic)
    const labels = registry.initiatives.filter(group => group.labels.some(label => epic.labels.includes(label)))
    const explicit = registry.initiatives.filter(group => group.epicIds.includes(epic.id))
    const group = labels[0] ?? explicit[0]
    const conflict = labels.length > 1 || explicit.some(item => item !== group)
    if (closed || conflict || !group) {
      const open = tasks.filter(task => task.bucket !== 'done')
      if (!closed || open.length) {
        const reason = closed ? 'closed' : conflict ? 'conflict' : 'unmapped'
        if (reason === 'conflict') warnings.push(`Conflicting initiative assignments for ${epic.key}.`)
        ungrouped.epics.push({ ...identity(epic), reason, tasks: open })
      }
      continue
    }
    groups.get(group.id)!.push({ ...identity(epic), tasks, mapping: labels.length ? 'label' : 'explicit',
      metrics: reportMetrics(tasks, asOf) })
  }
  ungrouped.openCount = ungrouped.noEpic.length + ungrouped.epics.reduce((sum, epic) => sum + epic.tasks.length, 0)
  const initiatives = registry.initiatives.map(group => reportInitiative(group, groups.get(group.id)!, asOf))
  if (initiatives.some(group => group.metrics.historyIncomplete)) warnings.push('Completion history is incomplete. Some resolution dates are unavailable.')
  return { siteId, projectId, observedAt, asOf, registryRevision: registry.revision, stale: false, warnings,
    ...(registry.brand && { brand: { name: registry.brand.name, logoUrl: registry.brand.logoUrl } }),
    snapshotId: [siteId, projectId, observedAt, registry.revision].join(':'), initiatives, ungrouped }
}
