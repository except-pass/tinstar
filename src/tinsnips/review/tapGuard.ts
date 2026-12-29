import { useEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

const DOUBLE_TAP_MS = 350
const DOUBLE_TAP_PX = 25

export interface TapLikeEvent {
  clientX?: number
  clientY?: number
  detail?: number
  pointerType?: string
  timeStamp?: number
  repeat?: boolean
  nativeEvent?: {
    clientX?: number
    clientY?: number
    detail?: number
    pointerType?: string
    timeStamp?: number
    repeat?: boolean
  }
}

interface TapPoint {
  at: number
  fromEvent: boolean
  clockAt: number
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

function eventTime(event?: TapLikeEvent): { at: number; fromEvent: boolean; clockAt: number } {
  const clockAt = Date.now()
  const native = event?.nativeEvent ?? event
  const ts = native && typeof native.timeStamp === 'number' && Number.isFinite(native.timeStamp) && native.timeStamp > 0
    ? native.timeStamp
    : null
  return ts !== null ? { at: ts, fromEvent: true, clockAt } : { at: clockAt, fromEvent: false, clockAt }
}

function isRepeatedKey(event?: TapLikeEvent): boolean {
  if (!event) return false
  return Boolean(event.repeat || event.nativeEvent?.repeat)
}

function isDoubleTap(prev: TapPoint | null, coords: { x: number; y: number } | null, time: { at: number; fromEvent: boolean; clockAt: number }): boolean {
  if (!prev || !coords) return false
  const elapsed = prev.fromEvent && time.fromEvent ? time.at - prev.at : time.clockAt - prev.clockAt
  return elapsed <= DOUBLE_TAP_MS && Math.hypot(coords.x - prev.x, coords.y - prev.y) <= DOUBLE_TAP_PX
}

export function ignoreKeyRepeat(event: ReactKeyboardEvent<HTMLButtonElement>) {
  if (event.repeat) event.preventDefault()
}

/**
 * Drops only the second half of a double tap (same place within 25 px and 350 ms by event timeStamp).
 * Deliberate taps at another spot, taps after the window, and separate keyboard presses count at once;
 * repeated key presses while a key is held are ignored.
 */
export function useTapGuard() {
  const lastTap = useRef<TapPoint | null>(null)
  const repeatHeld = useRef(false)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => { repeatHeld.current = event.repeat }
    const onKeyUp = () => { repeatHeld.current = false }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onKeyUp)
    }
  }, [])
  return useRef({
    changed: () => { lastTap.current = null },
    /** Checks without recording a tap (for elements behind a dialog that a decision tap just closed). */
    allows: (event?: TapLikeEvent) => !isDoubleTap(lastTap.current, pointerTapCoords(event), eventTime(event)),
    counts: (event?: TapLikeEvent) => {
      const coords = pointerTapCoords(event)
      if (!coords) {
        if (repeatHeld.current || isRepeatedKey(event)) return false
        lastTap.current = null
        return true
      }
      const time = eventTime(event)
      if (isDoubleTap(lastTap.current, coords, time)) return false
      lastTap.current = { ...time, x: coords.x, y: coords.y }
      return true
    },
  }).current
}
