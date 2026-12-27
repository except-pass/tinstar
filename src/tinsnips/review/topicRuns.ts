import type { ApproveProgress } from './client'
import type { CardReceipt, TopicCard } from './types'

/** One acceptance of a topic. It goes on while the owner uses the rest of the page. */
export interface TopicRun {
  /** The operation id of the acceptance. */
  id: string
  topic: string
  snapshotId?: string
  purpose?: 'topic' | 'batch'
  selectionOperationId?: string
  createdAt?: number
  /** The cards that were sent. The topic itself can get others in the meantime. */
  cards: TopicCard[]
  /** The cards without a tick. They leave the topic when at least one of the others was accepted. */
  left?: TopicCard[]
  progress: ApproveProgress
  receipts: CardReceipt[] | null
  error: string | null
}

export const runActive = (run: TopicRun | undefined) => Boolean(run && !run.receipts && !run.error)

const storeKey = (sample: boolean) => sample ? 'tinsnips.topicRuns.sample' : 'tinsnips.topicRuns'
type StoredRun = Pick<TopicRun, 'id' | 'topic' | 'cards' | 'left' | 'snapshotId' | 'purpose' | 'selectionOperationId' | 'createdAt'>

/** The acceptances whose end this tab has not seen. They survive a reload. */
export function storedRuns(sample: boolean): StoredRun[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(storeKey(sample)) ?? '[]')
    return Array.isArray(saved) ? saved as StoredRun[] : []
  } catch { return [] }
}

function write(sample: boolean, runs: StoredRun[]) {
  try { sessionStorage.setItem(storeKey(sample), JSON.stringify(runs)) } catch { /* Then a reload does not show it. */ }
}

export const forgetRun = (sample: boolean, id: string) => write(sample, storedRuns(sample).filter(run => run.id !== id))
export const storeRun = (sample: boolean, run: StoredRun) => write(sample, [...storedRuns(sample).filter(item => item.id !== run.id), run])
export const clearTopicRuns = (sample: boolean) => {
  try { sessionStorage.removeItem(storeKey(sample)) } catch { /* Ignore storage failures on clear. */ }
}
