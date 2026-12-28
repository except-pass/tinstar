// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { Feedback, FeedbackContext } from './Feedback'
import { FeedbackQueue } from './feedbackQueue'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

it('waits for explicit consent and leaves the next version usable during a slow write', () => {
  const queue = new FeedbackQueue(false)
  vi.stubGlobal('fetch', () => new Promise(resolve => setTimeout(resolve, 5000)))
  const first = { type: 'summary', version: { card_key: 'DEMO', review_cycle_id: 'one', packet_version: null,
    result_version: 'one', text: 'First', clip_sha256: null } } as const
  queue.voice.jobs = [{ subject: first, id: 'one' }]
  const view = (subject: FeedbackSubject) =>
    <FeedbackContext.Provider value={queue}><Feedback subject={subject} /></FeedbackContext.Provider>
  const ui = render(view(first))
  const tap = (text: string) => fireEvent.click(screen.getByText(text))
  fireEvent.click(screen.getByLabelText('Thumbs down'))
  tap('Remake Snip')
  tap('Wait')
  expect(queue.view(first).remake).toBeUndefined()
  tap('Remake Snip')
  tap('Use current feedback')
  expect(screen.getByText('Remake pending')).toBeTruthy()
  ui.rerender(view({ ...first, version: { ...first.version, card_key: 'OTHER', result_version: 'two', text: 'Second' } }))
  expect(screen.queryByText('Remake pending')).toBeNull()
  expect(new FeedbackQueue(false).view(first).remake?.state).toBe('requested')
})
