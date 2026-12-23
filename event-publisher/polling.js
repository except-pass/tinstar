import { setTimeout as sleep } from 'node:timers/promises'
import { isJournalBusyError } from './journal.js'

export async function pause(ms, signal) {
  try {
    await sleep(ms, undefined, { signal })
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  }
}

export async function pollProvider(observe, journal, interval, signal, {
  fromStart = false, initialDelayMs = 0, now = () => performance.now(), wait = pause,
} = {}) {
  if (interval && initialDelayMs > 0 && !signal?.aborted) {
    await wait(initialDelayMs, signal)
  }
  if (signal?.aborted) return false
  do {
    const start = now()
    let healthy
    try {
      healthy = await observe(journal, signal)
    } catch (error) {
      if (signal?.aborted && (error.name === 'AbortError' || isJournalBusyError(error))) return false
      throw error
    }
    if (!interval) return healthy
    const elapsed = fromStart ? now() - start : 0
    if (!signal.aborted) await wait(Math.max(0, interval * 1000 - elapsed), signal)
  } while (!signal.aborted)
}
