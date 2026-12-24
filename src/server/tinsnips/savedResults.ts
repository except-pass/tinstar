import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadTinsnipsConfigSync } from './config'
import { importVerdicts } from './import'
import type { TinsnipsStore } from './store'
import { getConfigRoot } from '../configRoot'

const seen = new WeakMap<TinsnipsStore, string>()
const pending = new WeakMap<TinsnipsStore, Promise<boolean>>()

/** Import saved Inspector results when the folder is configured and the log changed. */
export async function refreshSavedResults(store: TinsnipsStore, root = getConfigRoot()): Promise<boolean> {
  const running = pending.get(store)
  if (running) return running
  const folder = loadTinsnipsConfigSync(root).results
  if (!folder || !existsSync(folder)) return false
  const log = join(folder, 'results.jsonl')
  let stamp = 'missing'
  try {
    stamp = String(statSync(log).mtimeMs)
  } catch {
    stamp = 'missing'
  }
  if (stamp === 'missing') return false
  const key = JSON.stringify([folder, stamp])
  if (seen.get(store) === key) return false
  const task = importVerdicts(folder, store).then(counts => {
    if (!counts.unreadable) seen.set(store, key)
    return counts.imported + counts.refreshed > 0
  }).finally(() => pending.delete(store))
  pending.set(store, task)
  return task
}
