import { z } from 'zod'
import type { ParentAsks, ParentMateResolutions, ParentResolutions } from '../../shared/waitingOnMain'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readFleetSnapshot } from '../fleet/snapshot'
import { CachedObservation, retainMissing } from './observation'
import type { FleetSource } from './config'
import { record, text } from './values'
import { cardReferences } from './references'
import { queueSignals } from './queueInputs'
import { collectedDispatch } from './dispatchProvenance'
import { tswSnapshot } from './tswSnapshot'
import type { CodexActivity } from '../../shared/codexActivity'

const fields = <K extends string>(value: unknown, keys: K[]): Record<K, string | number | boolean | null> => Object.fromEntries(keys.map(key => {
  const item = record(value)[key]
  return [key, typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean' ? item : null]
})) as Record<K, string | number | boolean | null>

// Missing or malformed lists are unknown. Only an explicit [] proves no blockers.
const readinessFields = (value: unknown): {
  unresolved_blocker_ids?: string[]; blocked_by_ids?: string[]
  current_role?: string | null; hold_bucket?: string | null
} => {
  const row = record(value)
  const lists = Object.fromEntries(['unresolved_blocker_ids', 'blocked_by_ids'].flatMap(key => {
    const items = row[key]
    return Array.isArray(items) && items.every(item => typeof item === 'string' && !!item.trim()) ? [[key, items]] : []
  }))
  return { ...lists, current_role: text(row.current_role), hold_bucket: text(row.hold_bucket) }
}

// Persistent second mates are not spawned tasks and have no spawn generation.
// Kind, role, or a secondmate_current record id identifies the row.
const secondMateIds = (snapshot: Record<string, unknown>) => {
  const records = record(snapshot.secondmate_current).records
  const ids = new Set<string>()
  if (!Array.isArray(records)) return ids
  for (const row of records) {
    const id = text(record(row).id)
    if (id) ids.add(id)
  }
  return ids
}

const secondMateRow = (task: unknown, mates: ReadonlySet<string>) => {
  const row = record(task)
  const id = text(row.id)
  return text(row.kind) === 'secondmate' || text(row.role) === 'secondmate' || (id !== null && mates.has(id))
}

const codexFields = (task: Record<string, unknown>): { codex?: CodexActivity | null; codex_reason?: string | null } => {
  if (!('codex' in task)) return {}
  const value = record(task.codex)
  return { codex: task.codex ? {
    last_activity_at: text(value.last_activity_at), observed_at: text(value.observed_at),
    session_file: text(value.session_file), turn_open: typeof value.turn_open === 'boolean' ? value.turn_open : null,
  } : null, codex_reason: text(task.codex_reason) }
}

const parentAsksSchema = z.object({
  status: z.enum(['known', 'unknown']), observed_at: z.string().datetime({ offset: true }),
  items: z.array(z.object({ key: z.string().min(1), corr: z.string().nullable(), state: z.enum(['blocked', 'needs-decision']), at: z.number().int().nonnegative().nullable(), text: z.string() })),
})
function parentAsksField(value: unknown): { parent_asks?: ParentAsks } {
  const parsed = parentAsksSchema.safeParse(value)
  return parsed.success ? { parent_asks: parsed.data } : {}
}

const parentResolutionsSchema = z.object({
  status: z.enum(['known', 'unknown']), observed_at: z.string().datetime({ offset: true }),
  mates: z.record(z.string().min(1), z.object({
    status: z.enum(['known', 'unknown']),
    keys: z.array(z.object({ key: z.string().min(1), at: z.number().int().nonnegative() })),
    corrs: z.array(z.object({ corr: z.string().min(1), at: z.number().int().nonnegative() })).optional(),
  })),
})
export const acceptedMateCloses = Symbol('acceptedMateCloses')
type AcceptedMateClose = { id: string; generation: string | null; close: ParentMateResolutions }
function parentResolutionsField(value: unknown): {
  parent_resolutions?: ParentResolutions
  [acceptedMateCloses]?: ReadonlyMap<string, AcceptedMateClose>
} {
  const parsed = parentResolutionsSchema.safeParse(value)
  return parsed.success ? { parent_resolutions: parsed.data } : {}
}

export function fleetObservation(source: FleetSource) {
  // File publication includes snapshot generation and transport between homes.
  const maxAgeMs = source.snapshotFile ? 300_000 : 60_000
  return new CachedObservation(async () => {
    const snapshot = await readFleetSnapshot(source.home, source.snapshotFile)
    // A wrong publisher/path must not silently move work between homes.
    if (snapshot.fm_home !== source.home || typeof snapshot.generated !== 'string') throw new Error('snapshot identity/timestamp missing or mismatched')
    let ledger: { bytes: number; modifiedAt: string } | null = null
    if (!source.snapshotFile) {
      try {
        const info = await stat(join(source.home, 'state', 'fleet-ledger.jsonl'))
        ledger = { bytes: info.size, modifiedAt: info.mtime.toISOString() }
      } catch { /* optional change signal; not execution history */ }
    }
    const mates = secondMateIds(snapshot)
    const tasks = snapshot.tasks.map(task => ({
      ...queueSignals(task),
      ...codexFields(task),
      ...collectedDispatch(record(task.backlog), 'task.backlog.body_lines'),
      ...fields(task, ['id', 'kind', 'harness', 'model', 'branch', 'project', 'spawn_gen', 'backend']),
      kind: secondMateRow(task, mates) ? 'secondmate' : fields(task, ['kind']).kind,
      remote: task.remote ? fields(task.remote, ['host', 'root']) : null,
      // Identity uses a tuple, never delimiter concatenation or array position.
      identity: { fm_home: source.home, task_id: text(task.id), spawn_gen: text(task.spawn_gen) },
      cardReferences: [...cardReferences(task, 'task'), ...cardReferences(record(task.backlog), 'task.backlog')],
      current_state: fields(task.current_state, ['state', 'source', 'detail', 'observed_at', 'freshness']),
      endpoint: fields(task.endpoint, ['exists', 'agent_alive', 'status', 'observed_at', 'freshness']),
      paths: { home: text(record(record(task.paths).home).path), worktree: text(record(record(task.paths).worktree).path) },
      last_event: fields(record(record(task.paths).status_log).last_event, ['state', 'note', 'raw', 'age_seconds']),
      lastEventText: text(record(task.hints).last_event_text),
      pr: fields(task.pr, ['url', 'source', 'head']),
      ...tswSnapshot(record(task.backlog), 'task.backlog.body_lines', task.yolo),
      backlog: { ...fields(task.backlog, ['id', 'title', 'state', 'hold_reason', 'blocked_by', 'hold_until']), ...readinessFields(task.backlog) },
    }))
    const backlog = snapshot.backlog?.records
    const inventory = record(snapshot.main_inventory)
    const ids = inventory.orphan_in_flight
    const orphans = Array.isArray(ids) && ids.every((id): id is string => typeof id === 'string' && !!id.trim()) ? ids : []
    // Named in-flight items can run elsewhere. They do not hide other local task records.
    const namedOnly = inventory.valid === false && inventory.reason === 'in-flight backlog item has no child metadata' &&
      Array.isArray(backlog) && orphans.length > 0 && orphans.every(id => backlog.some(row => record(row).id === id && record(row).state === 'in_flight'))
    const clip = (value: string, max = 80) => value.replace(/\s+/g, ' ').trim().slice(0, max)
    const affectedNames = (values: Array<string | null | undefined>) =>
      [...new Set(values.map(value => value ? clip(value) : '').filter(Boolean))].slice(0, 3)
    const duplicateNames = (values: Array<string | null>) => {
      const counts = new Map<string, number>()
      for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1)
      return affectedNames([...counts.entries()].filter(([, count]) => count > 1).map(([value]) => value))
    }
    const reasons: string[] = []
    if (!Array.isArray(backlog) || snapshot.backlog?.present !== true) reasons.push('backlog absent')
    if (inventory.valid !== true && !namedOnly) {
      const inventoryReason = text(inventory.reason)
      const orphanNames = affectedNames(orphans)
      reasons.push([inventoryReason ? `inventory invalid: ${clip(inventoryReason, 160)}` : 'inventory invalid',
        ...(orphanNames.length ? [`(${orphanNames.join(', ')})`] : [])].join(' '))
    }
    if (Array.isArray(backlog)) {
      const missingBacklog = backlog.filter(row => !text(record(row).id))
      if (missingBacklog.length) {
        const names = affectedNames(missingBacklog.map(row => text(record(row).title)))
        reasons.push(names.length ? `backlog row without id: ${names.join(', ')}` : 'backlog row without id')
      }
      const duplicateBacklog = duplicateNames(backlog.map(row => text(record(row).id)))
      if (duplicateBacklog.length) reasons.push(`two backlog rows with the same id: ${duplicateBacklog.join(', ')}`)
    }
    const missingTasks = tasks.flatMap((task, index) => task.identity.task_id ? [] : [text(task.backlog.title) ?? text(record(snapshot.tasks[index]).title) ?? text(task.branch) ?? task.identity.spawn_gen ?? ''])
    if (missingTasks.length) {
      const names = affectedNames(missingTasks)
      reasons.push(names.length ? `task without id: ${names.join(', ')}` : 'task without id')
    }
    const duplicateTasks = duplicateNames(tasks.map(task => task.identity.task_id))
    if (duplicateTasks.length) reasons.push(`two tasks with the same id: ${duplicateTasks.join(', ')}`)
    // A missing spawn_gen keeps that single worker unconfirmed without marking the list partial.
    // Duplicate backlog IDs can hide contradictory dispatch notes behind a first-match join.
    const partialReason = reasons.length ? reasons.join('; ') : null
    const complete = partialReason === null
    return {
      observedAt: snapshot.generated, coverage: complete ? 'complete' as const : 'partial' as const,
      partialReason,
      data: {
        ...parentAsksField(snapshot.parent_asks),
        ...parentResolutionsField(snapshot.parent_resolutions),
        schema: snapshot.schema, fm_home: source.home, generated: snapshot.generated,
        coverageScope: 'home-task-metadata-and-backlog; child homes and runtime liveness are independent',
        main_inventory: { ...fields(inventory, ['valid', 'reason', 'unstructured_current_count']),
          ...(orphans.length ? { orphan_in_flight: orphans } : {}) },
        backlogPresent: typeof snapshot.backlog?.present === 'boolean' ? snapshot.backlog.present : null,
        ledger: { role: 'change-signal-only', cursor: ledger, scope: source.snapshotFile ? 'not-collected' : 'local-file-stat' },
        tasks, backlog: Array.isArray(backlog) ? backlog.map(row => ({ ...queueSignals(row), ...readinessFields(row), ...collectedDispatch(row, 'backlog.body_lines'), ...fields(row, [
          'id', 'title', 'state', 'kind', 'repo', 'hold_reason', 'hold_until', 'blocked_by', 'captain_actionable', 'pr_url',
        ]), cardReferences: cardReferences(row, 'backlog'), ...tswSnapshot(row, 'backlog.body_lines') })) : null,
      },
    }
  }, 20_000, maxAgeMs, 'Fleet snapshot unavailable, invalid, or from a different home; check the configured source', Date.now, (previous, current) => ({ ...current,
    tasks: retainMissing(previous.tasks, current.tasks, task => JSON.stringify(task.identity)),
    backlog: previous.backlog || current.backlog ? retainMissing(previous.backlog ?? [], current.backlog ?? [], entry => String(entry.id)) : null,
  }), (previous, current, coverage) => {
    const resolutions = current.parent_resolutions
    const mates = resolutions && Date.parse(resolutions.observed_at) <= Date.now() + 60_000 ? resolutions.mates : undefined
    const accepted = new Map<string, AcceptedMateClose>()
    const ids = new Map<string, number>()
    const homes = new Map<string, number>()
    for (const task of current.tasks) {
      if (typeof task.id === 'string') ids.set(task.id, (ids.get(task.id) ?? 0) + 1)
      const { home } = task.paths
      if (task.kind === 'secondmate' && home) homes.set(home, (homes.get(home) ?? 0) + 1)
    }
    for (const task of current.tasks) {
      const { id, kind, paths: { home } } = task
      if (kind !== 'secondmate' || typeof id !== 'string' || !home) continue
      if (ids.get(id) !== 1 || homes.get(home) !== 1) continue
      const generation = task.identity.spawn_gen
      const close = mates?.[id]
      const prior = previous?.[acceptedMateCloses]?.get(home)
      if (close?.status === 'known') accepted.set(home, { id, generation, close })
      else if (prior?.id === id && prior.generation === generation) accepted.set(home, prior)
    }
    for (const [home, prior] of previous?.[acceptedMateCloses] ?? []) {
      if (accepted.has(home) || (coverage === 'complete' && !ids.has(prior.id))) continue
      const compatible = current.tasks.every(task => {
        const mate = task.kind === 'secondmate'
        const taskHome = task.paths.home
        return task.id !== prior.id
          ? !mate || taskHome !== home
          : mate && (!taskHome || taskHome === home) && task.identity.spawn_gen === prior.generation
      })
      if (compatible) accepted.set(home, prior)
    }
    return { ...current, [acceptedMateCloses]: accepted }
  })
}
