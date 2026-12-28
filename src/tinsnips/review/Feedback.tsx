import { VoiceFeedback } from './VoiceFeedback'
import { createContext, useContext, useEffect, useReducer, useState } from 'react'
import { feedbackCategories, type FeedbackSubject } from '../../shared/snipFeedback'
import type { FeedbackQueue } from './feedbackQueue'
import { Icon } from './icons'
import type { CardDetail, TopicCard } from './types'

export const FeedbackContext = createContext<FeedbackQueue | null>(null)

export function displayedVersion(card: CardDetail | TopicCard, text: string) {
  return {
    card_key: card.id, review_cycle_id: card.reviewCycleId ?? '', packet_version: card.packetVersion,
    result_version: card.resultVersion ?? '', text, clip_sha256: 'clipSha256' in card ? card.clipSha256 ?? null : null,
  }
}

export function Feedback({ subject }: { subject: FeedbackSubject }) {
  const queue = useContext(FeedbackContext)
  if (!queue) return null
  return <Rating key={JSON.stringify(subject)} queue={queue} subject={subject} />
}

function Rating({ queue, subject }: { queue: FeedbackQueue; subject: FeedbackSubject }) {
  const [snapshot] = useState(subject)
  const [, refresh] = useReducer(n => n + 1, 0)
  useEffect(() => queue.watch(snapshot, refresh), [queue, snapshot])
  const [open, setOpen] = useState(false)
  const { rating, ids, text, status } = queue.view(snapshot)
  const question = snapshot.type === 'group' ? 'Were these summaries helpful?' : 'Was this a good Snip?'
  function rate(next: 'up' | 'down') {
    if (next === 'down' && rating === next && !open) {
      setOpen(true)
      return
    }
    const value = next === rating ? null : next
    queue.add(snapshot, { kind: 'rating', payload: { value } })
    setOpen(value === 'down')
  }
  return (
    <div className="feedback" role="group" aria-label={question}>
      <div className="feedback-row">
        <strong>{question}</strong>
        <small role="status">{status}</small>
        <button type="button" aria-label="Thumbs up" aria-pressed={rating === 'up'} onClick={() => rate('up')}>
          <Icon id="thumb" />
        </button>
        <button type="button" aria-label="Thumbs down" aria-pressed={rating === 'down'} aria-expanded={open} onClick={() => rate('down')}>
          <Icon id="thumb" />
        </button>
      </div>
      {open && <>
        <strong>What could be better?</strong>
        <small>Select any that apply.</small>
        <div className="feedback-chips">
          {Object.entries(feedbackCategories).map(([id, label]) => {
            if (snapshot.type !== 'snip' && (id === 'poor_visuals' || id === 'poor_narration')) return null
            const selected = ids.includes(id)
            return <button key={id} type="button" aria-pressed={selected} onClick={() => queue.add(snapshot, {
              kind: 'categories', payload: { ids: selected ? ids.filter(item => item !== id) : [...ids, id], taxonomy: 1 },
            })}>{label}</button>
          })}
        </div>
        <label>
          <strong>Additional feedback</strong><small>Optional</small>
          <textarea rows={2} placeholder="What should we have done differently?" value={text}
            onChange={event => queue.add(snapshot, { kind: 'text', payload: { text: event.target.value } })}
            onBlur={queue.flush} />
        </label>
        <VoiceFeedback subject={snapshot} queue={queue} />
        <button type="button" className="dismiss" onClick={() => setOpen(false)}>Dismiss</button>
      </>}
    </div>
  )
}
