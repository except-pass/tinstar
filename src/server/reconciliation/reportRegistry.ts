import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import { projectReport, readRegistry, registryPath, type ReportInventory } from './executiveReport'

const name = z.string().trim().min(1)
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
  const path = registryPath()
  const temporary = path + '.' + registry.revision
  try {
    writeFileSync(temporary, JSON.stringify(registry, null, 2) + '\n', { mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
  return { report, registry }
}
