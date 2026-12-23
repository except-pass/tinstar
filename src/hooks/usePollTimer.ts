import { useEffect, useMemo } from 'react'

/** Only reschedule idle polls. A running read will schedule its own successor. */
export function usePollTimer(slowMs?: number, normalMs = 20_000) {
  const poll = useMemo(() => {
    let delay: number | undefined
    let timer: ReturnType<typeof setTimeout>
    let next: (() => void) | undefined
    function cancel() {
      clearTimeout(timer)
      next = undefined
    }
    function schedule(read: () => void, refreshing: boolean) {
      cancel()
      next = read
      timer = setTimeout(() => { next = undefined; read() }, delay ?? (refreshing ? 1000 : normalMs))
    }
    function setDelay(ms?: number) {
      delay = ms
      if (!next) return
      const read = next
      cancel()
      if (ms) schedule(read, false)
      else read()
    }
    return { cancel, schedule, setDelay }
  }, [normalMs])
  useEffect(() => { poll.setDelay(slowMs) }, [poll, slowMs])
  return poll
}
