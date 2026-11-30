import { setTimeout as sleep } from 'node:timers/promises'

export async function pause(ms, signal) {
  try {
    await sleep(ms, undefined, { signal })
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  }
}

export async function pollProvider(observe, journal, interval, signal, {
  fromStart = false, now = () => performance.now(), wait = pause,
} = {}) {
  do {
    const start = now()
    const healthy = await observe(journal, signal)
    if (!interval) return healthy
    const elapsed = fromStart ? now() - start : 0
    if (!signal.aborted) await wait(Math.max(0, interval * 1000 - elapsed), signal)
  } while (!signal.aborted)
}
