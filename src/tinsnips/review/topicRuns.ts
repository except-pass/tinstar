import type { ApproveProgress } from './client'
import type { CardReceipt } from './types'

/** One acceptance of a topic. It goes on while the owner uses the rest of the page. */
export interface TopicRun {
  /** The operation id of the acceptance. */
  id: string
  topic: string
  progress: ApproveProgress
  receipts: CardReceipt[] | null
  error: string | null
}

export const runActive = (run: TopicRun | undefined) => Boolean(run && !run.receipts && !run.error)

const STORE_KEY = 'tinsnips.topicOperations'
type StoredRun = { id: string; topic: string; total: number }

/** The acceptances whose end this tab has not seen. They survive a reload. */
export function storedRuns(): StoredRun[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(STORE_KEY) ?? '[]')
    return Array.isArray(saved) ? saved as StoredRun[] : []
  } catch { return [] }
}

function write(runs: StoredRun[]) {
  try { sessionStorage.setItem(STORE_KEY, JSON.stringify(runs)) } catch { /* Then a reload does not show it. */ }
}

export const forgetRun = (id: string) => write(storedRuns().filter(run => run.id !== id))
export const storeRun = (run: StoredRun) => write([...storedRuns().filter(item => item.id !== run.id), run])
