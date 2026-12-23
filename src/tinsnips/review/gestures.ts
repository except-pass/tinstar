export type SwipeResult = 'left' | 'right' | null

export function readSwipe(startX: number, startY: number, endX: number, endY: number): SwipeResult {
  const dx = endX - startX
  const dy = endY - startY
  if (Math.abs(dy) > Math.abs(dx)) return null
  if (Math.abs(dx) < 56) return null
  return dx > 0 ? 'right' : 'left'
}
