export type SwipeResult = 'left' | 'right' | null

const BLOCKED_SWIPE_ORIGIN = 'video, button, a, input, textarea, select, [role="slider"], [data-compare-slider]'

export function readSwipe(startX: number, startY: number, endX: number, endY: number): SwipeResult {
  const dx = endX - startX
  const dy = endY - startY
  if (Math.abs(dy) > Math.abs(dx)) return null
  if (Math.abs(dx) < 56) return null
  return dx > 0 ? 'right' : 'left'
}

export function swipeAllowed(target: EventTarget | null, pointerType: string): boolean {
  if (pointerType !== 'touch') return false
  if (!(target instanceof Element)) return true
  return target.closest(BLOCKED_SWIPE_ORIGIN) === null
}
