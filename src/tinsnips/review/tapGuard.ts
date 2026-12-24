import { useRef } from 'react'

const SECOND_TAP_MS = 700

/** For a button that stands where another one stood. The second half of a double tap must not press it. */
export function useTapGuard() {
  const since = useRef(0)
  return useRef({
    /** The button has a new meaning from now on. */
    changed: () => { since.current = Date.now() },
    counts: () => Date.now() - since.current >= SECOND_TAP_MS,
  }).current
}
