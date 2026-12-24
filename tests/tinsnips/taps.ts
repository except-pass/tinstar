import { vi } from 'vitest'

/** Lets the time pass in which a button that has just appeared takes no tap. */
export function afterDoubleTap(ms = 700) {
  if (vi.isFakeTimers()) {
    vi.setSystemTime(Date.now() + ms)
    return
  }
  const before = Date.now
  Date.now = () => before.call(Date) + ms
}
