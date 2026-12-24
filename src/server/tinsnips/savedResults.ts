import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadTinsnipsConfigSync } from './config'
import { importVerdicts } from './import'
import type { TinsnipsStore } from './store'
import { getConfigRoot } from '../configRoot'

const seen = new Map<string, string>()

/** Import saved Inspector results when the folder is configured and the log changed. */
export async function refreshSavedResults(store: TinsnipsStore, root = getConfigRoot()): Promise<boolean> {
  const folder = loadTinsnipsConfigSync(root).results
  if (!folder || !existsSync(folder)) return false
  const log = join(folder, 'results.jsonl')
  let stamp = 'missing'
  try {
    stamp = String(statSync(log).mtimeMs)
  } catch {
    stamp = 'missing'
  }
  const key = `${root}\0${folder}`
  if (seen.get(key) === stamp) return false
  seen.set(key, stamp)
  if (stamp === 'missing') return false
  const counts = await importVerdicts(folder, store)
  return counts.imported + counts.refreshed > 0
}
