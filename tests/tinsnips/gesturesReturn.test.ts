import { describe, expect, it } from 'vitest'
import { readSwipe } from '../../src/tinsnips/review/gestures'
import { clearReturnState, loadReturnState, saveReturnState } from '../../src/tinsnips/review/returnState'

describe('TinSnips gestures and return state', () => {
  it('treats vertical movement and short moves as no swipe', () => {
    expect(readSwipe(10, 10, 20, 90)).toBeNull()
    expect(readSwipe(10, 10, 40, 12)).toBeNull()
    expect(readSwipe(10, 10, 90, 12)).toBe('right')
    expect(readSwipe(90, 10, 10, 12)).toBe('left')
  })

  it('round-trips playback return state and clears it', () => {
    saveReturnState({
      cardId: 'DEMO-31',
      chapterId: 'change',
      timeS: 4.2,
      playing: false,
      selectedIds: ['DEMO-31', 'DEMO-32'],
      revision: 'rev-demo-31-1',
    })
    expect(loadReturnState()).toEqual({
      cardId: 'DEMO-31',
      chapterId: 'change',
      timeS: 4.2,
      playing: false,
      selectedIds: ['DEMO-31', 'DEMO-32'],
      revision: 'rev-demo-31-1',
    })
    clearReturnState()
    expect(loadReturnState()).toBeNull()
  })
})
