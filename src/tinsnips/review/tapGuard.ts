import { useRef } from 'react'

const DOUBLE_TAP_MS = 350
const DOUBLE_TAP_PX = 25

export interface TapLikeEvent {
  clientX?: number
  clientY?: number
  detail?: number
  pointerType?: string
  nativeEvent?: {
    clientX?: number
    clientY?: number
    detail?: number
    pointerType?: string
  }
}

interface TapPoint {
  at: number
  x: number
  y: number
}

function pointerTapCoords(event?: TapLikeEvent): { x: number; y: number } | null {
  if (!event) return null
  const native = event.nativeEvent ?? event
  const pointerType = typeof (native as { pointerType?: unknown }).pointerType === 'string'
    ? (native as { pointerType: string }).pointerType
    : ''
  const detail = typeof native.detail === 'number' ? native.detail : 0
  const x = typeof native.clientX === 'number' ? native.clientX : 0
  const y = typeof native.clientY === 'number' ? native.clientY : 0
  // Keyboard activation (Enter / Space) and unpositioned synthetic clicks have detail === 0 and (0, 0) with no pointerType.
  if (!pointerType && detail === 0 && x === 0 && y === 0) return null
  return { x, y }
}

function isDoubleTap(prev: TapPoint | null, coords: { x: number; y: number } | null, now: number): boolean {
  if (!prev || !coords) return false
  return now - prev.at <= DOUBLE_TAP_MS && Math.hypot(coords.x - prev.x, coords.y - prev.y) <= DOUBLE_TAP_PX
}

/**
 * Drops only the second half of a double tap (same place within 25 px and 350 ms of the previous tap).
 * Deliberate taps at another spot, taps after the window, and keyboard presses count at once.
 */
export function useTapGuard() {
  const lastTap = useRef<TapPoint | null>(null)
  return useRef({
    changed: () => { lastTap.current = null },
    /** Checks without recording a tap (for elements behind a dialog that a decision tap just closed). */
    allows: (event?: TapLikeEvent) => !isDoubleTap(lastTap.current, pointerTapCoords(event), Date.now()),
    counts: (event?: TapLikeEvent) => {
      const coords = pointerTapCoords(event)
      if (!coords) {
        lastTap.current = null
        return true
      }
      const now = Date.now()
      if (isDoubleTap(lastTap.current, coords, now)) return false
      lastTap.current = { at: now, x: coords.x, y: coords.y }
      return true
    },
  }).current
}
