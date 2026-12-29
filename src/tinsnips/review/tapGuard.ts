import { useRef } from 'react'
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'

const DOUBLE_TAP_MS = 350
const DOUBLE_TAP_PX = 48

export function ignoreKeyRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
}

export function useTapGuard() {
  const lastTap = useRef<{ x: number; y: number; at: number; control: Element } | null>(null)
  return (event: ReactMouseEvent<HTMLDivElement>) => {
    const click = event.nativeEvent
    const { clientX: x, clientY: y, timeStamp: at } = click
    const positioned = click.detail || x || y || ('pointerType' in click && click.pointerType)
    if (!positioned || !(event.target instanceof Element)) {
      lastTap.current = null
      return
    }
    const control = event.target.closest('button, a, input, textarea, select, summary, video, audio, [role="button"]') ?? event.target
    const prev = lastTap.current
    lastTap.current = { x, y, at, control }
    if (!prev || at - prev.at > DOUBLE_TAP_MS || Math.hypot(x - prev.x, y - prev.y) > DOUBLE_TAP_PX) return
    if (control !== prev.control || control.matches('button.btn, button.primary, button.snip, button.retry, .detail-actions button')) {
      event.stopPropagation()
      event.preventDefault()
    }
  }
}
