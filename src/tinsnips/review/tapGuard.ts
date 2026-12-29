import { useRef } from 'react'
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'

const DOUBLE_TAP_MS = 350
const DOUBLE_TAP_PX = 48

export const reviewTransition = {
  'data-review-transition': '',
  onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
  },
}

export function useTapGuard() {
  const lastTap = useRef<{ x: number; y: number; at: number } | null>(null)
  return (event: ReactMouseEvent<HTMLDivElement>) => {
    const click = event.nativeEvent
    const { clientX: x, clientY: y, timeStamp: at } = click
    const positioned = click.detail || x || y || ('pointerType' in click && click.pointerType)
    const prev = lastTap.current
    if (positioned && prev && at - prev.at <= DOUBLE_TAP_MS && Math.hypot(x - prev.x, y - prev.y) <= DOUBLE_TAP_PX) {
      event.stopPropagation()
      event.preventDefault()
      return
    }
    if (event.target instanceof Element && event.target.closest('button[data-review-transition]:enabled')) {
      lastTap.current = positioned ? { x, y, at } : null
    }
  }
}
