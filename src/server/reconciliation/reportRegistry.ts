import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import type { ExecutiveReport } from '../../shared/executiveReport'
import { projectReport, readRegistry, registryPath, ReportUnavailable, validatedInventoryIssues,
  type InventoryIssue, type ReportInventory, type ReportRegistry } from './executiveReport'

const name = z.string().trim().min(1)
const initiativeLabelPattern = /^initiative-([a-z0-9]+(?:-[a-z0-9]+)*)$/
export const registryPatch = z.object({
  revision: name,
  changes: z.array(z.discriminatedUnion('op', [
    z.object({ op: z.literal('map'), epicId: name, initiativeId: name }),
    z.object({ op: z.literal('unmap'), epicId: name }),
    z.object({ op: z.literal('create'), name, purpose: z.string(), icon: name }),
    z.object({ op: z.literal('rename'), initiativeId: name, name }),
  ])).min(1),
})
export type RegistryPatch = z.infer<typeof registryPatch>
export class InvalidRegistryChange extends Error {}

function writeRegistry(registry: ReportRegistry) {
  const path = registryPath()
  const temporary = path + '.' + registry.revision
  try {
    writeFileSync(temporary, JSON.stringify(registry, null, 2) + '\n', { mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function titleFromInitiativeLabel(label: string): string | null {
  const match = initiativeLabelPattern.exec(label)
  if (!match) return null
  return match[1]!.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

function findCompatibleManualGroup(
  carrying: InventoryIssue[],
  label: string,
  groups: ReportRegistry['initiatives'],
  epicInitiativeLabels: Map<InventoryIssue, string[]>,
  activeEpicsById: Map<string, InventoryIssue>,
) {
  let target: ReportRegistry['initiatives'][number] | undefined
  for (const epic of carrying) {
    if (epicInitiativeLabels.get(epic)!.some(other => other !== label)) return undefined
    if (groups.some(group => group.labels.some(existing => epic.labels.includes(existing)))) return undefined
    const explicit = groups.filter(group => group.epicIds.includes(epic.id))
    if (explicit.length > 1) return undefined
    if (explicit.length === 1) {
      const candidate = explicit[0]!
      if (candidate.labels.length > 0) return undefined
      if (target && target !== candidate) return undefined
      target = candidate
    }
  }
  if (!target) return undefined
  // Leave the manual group untouched if another active epic mapped to it carries a competing initiative label.
  for (const epicId of target.epicIds) {
    const mappedEpic = activeEpicsById.get(epicId)
    if (!mappedEpic) continue
    if (epicInitiativeLabels.get(mappedEpic)!.some(other => other !== label)) return undefined
  }
  return target
}

// Called under the private registry lock. Reconcile active epic labels against
// the current on-disk registry and avoid writing when nothing changes.
export function discoverInitiatives(source: ReportInventory): { report: ExecutiveReport; changed: boolean } {
  const registry = readRegistry()
  if (registry.siteId !== source.siteId || registry.projectId !== source.projectId) {
    throw new ReportUnavailable('Reporting registry belongs to a different work project.')
  }
  const issues = validatedInventoryIssues(source)
  const activeEpics = issues.filter(row => row.kind === 'Epic' && row.status !== 'Done' && row.status !== 'Canceled')
  const activeEpicsById = new Map(activeEpics.map(epic => [epic.id, epic]))
  const epicInitiativeLabels = new Map<InventoryIssue, string[]>()
  const discoveredLabels = new Set<string>()
  for (const epic of activeEpics) {
    const valid = [...new Set(epic.labels)].filter(label => initiativeLabelPattern.test(label))
    epicInitiativeLabels.set(epic, valid)
    for (const label of valid) discoveredLabels.add(label)
  }

  let changed = false
  const groups = registry.initiatives
  const sortedLabels = [...discoveredLabels].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const label of sortedLabels) {
    if (groups.some(group => group.labels.includes(label))) continue
    const carrying = activeEpics.filter(epic => epicInitiativeLabels.get(epic)!.includes(label))
    const compatible = findCompatibleManualGroup(carrying, label, groups, epicInitiativeLabels, activeEpicsById)
    if (compatible) {
      compatible.labels.push(label)
      changed = true
      continue
    }
    const derivedName = titleFromInitiativeLabel(label)
    if (!derivedName) continue
    groups.push({
      id: randomUUID(),
      name: derivedName,
      purpose: '',
      icon: 'layers',
      executive: false,
      product: false,
      labels: [label],
      epicIds: [],
    })
    changed = true
  }

  if (!changed) return { report: projectReport(source, registry), changed: false }
  registry.revision = randomUUID()
  const report = projectReport(source, registry)
  writeRegistry(registry)
  return { report, changed: true }
}

// Called under the private registry lock. Validate and project the entire batch
// before publishing so an invalid edit cannot leave a partially updated file.
export function commitRegistry(source: ReportInventory, patch: RegistryPatch) {
  const registry = readRegistry()
  if (registry.revision !== patch.revision) return { revision: registry.revision }
  const groups = registry.initiatives
  function initiative(id: string) {
    const target = groups.find(group => group.id === id)
    if (!target) throw new InvalidRegistryChange('Unknown initiative.')
    return target
  }
  for (const change of patch.changes) {
    if (change.op === 'create') {
      groups.push({ id: randomUUID(), name: change.name, purpose: change.purpose, icon: change.icon,
        labels: [], epicIds: [], executive: false, product: false })
    } else if (change.op === 'rename') {
      initiative(change.initiativeId).name = change.name
    } else {
      const epic = source.issues.find(row => row.kind === 'Epic' && row.id === change.epicId)
      if (!epic) throw new InvalidRegistryChange('Epic unavailable.')
      const target = change.op === 'map' ? initiative(change.initiativeId) : undefined
      const labeled = groups.filter(group => group.labels.some(label => epic.labels.includes(label)))
      if (target && labeled.some(group => group !== target)) throw new InvalidRegistryChange('A Jira label controls this assignment.')
      for (const group of groups) group.epicIds = group.epicIds.filter(id => id !== epic.id)
      // Unmapping removes explicit assignments only, including conflicts.
      if (target && !labeled.length) target.epicIds.push(epic.id)
    }
  }
  registry.revision = randomUUID()
  const report = projectReport(source, registry)
  writeRegistry(registry)
  return { report }
}
