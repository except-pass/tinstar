import { SnipTime, waitingStep } from './SnipTime'
import { apiUrl } from '../../apiClient'
import { TINSNIPS_API_BASE } from '../../shared/tinsnipsApi'
import { VoiceFeedback } from './VoiceFeedback'
import { createContext, useContext, useEffect, useReducer, useState } from 'react'
import { feedbackCategories, type FeedbackSubject } from '../../shared/snipFeedback'
import { feedbackTextLimit, type FeedbackQueue } from './feedbackQueue'
import { Icon } from './icons'
import type { CardDetail, TopicCard } from './types'

export const FeedbackContext = createContext<FeedbackQueue | null>(null)

export function displayedVersion(card: CardDetail | TopicCard, text: string) {
  return {
    snip_version: card.snipVersion, card_key: card.id, review_cycle_id: card.reviewCycleId ?? '', packet_version: card.packetVersion,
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
  const { rating, ids, text, status, remake, transcript } = queue.view(snapshot)
  const question = snapshot.type === 'group' ? 'Were these summaries helpful?' : 'Was this a good Snip?'
  const [recording, setRecording] = useState(false)
  const [choosing, choose] = useState(false)
  function request() {
    queue.add(snapshot, { kind: 'remake', payload: { state: 'requested' } })
    choose(false)
    if (!recording) setOpen(false)
  }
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
        {(!open || !transcript || transcript.state === 'deleted') &&
          <small role="status">{status || (queue.recentlySaved(snapshot) ? 'Saved' : '')}</small>}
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
          <textarea maxLength={feedbackTextLimit} rows={2} placeholder="What should we have done differently?" value={text}
            onChange={event => queue.add(snapshot, { kind: 'text', payload: { text: event.target.value } })}
            onBlur={queue.flush} />
        </label>
        <VoiceFeedback onRecording={setRecording} subject={snapshot} queue={queue} />
        <div className="voice-actions">
          {snapshot.type !== 'group' && (!remake || remake.state === 'failed') && (choosing ? <>
            <small>Spoken feedback is still pending. Wait for it or continue without it.</small>
            <button type="button" onClick={() => choose(false)}>Wait</button>
            <button type="button" onClick={request}>Use current feedback</button>
          </> : <button type="button" className="snip" onClick={() => {
            const pending = queue.voice.jobs.some(job => job.action !== 'cancel' && job.action !== 'ack' &&
              job.draft === undefined && job.id !== transcript?.job_id && JSON.stringify(job.subject) === JSON.stringify(snapshot))
            if (recording || pending) choose(true)
            else request()
          }}>Remake Snip</button>)}
          <button type="button" className="dismiss" onClick={() => { choose(false); setOpen(false) }}>Dismiss</button>
        </div>
      </>}
      {remake?.state === 'requested' && <small role="status">Remake pending · <SnipTime
        step={remake.step ?? waitingStep} readyAt={remake.expected_at} /></small>}
      {remake?.state === 'failed' && <small role="status">Remake failed · {remake.reason}</small>}
      {remake?.state === 'ready' && remake.subject && <Ready subject={remake.subject} />}
    </div>
  )
}

export function VersionContent({ subject, count = 1 }: { subject: FeedbackSubject; count?: number }) {
  if (subject.type === 'group') return null
  const hash = subject.version.clip_sha256
  return <>
    <p style={{ whiteSpace: 'pre-wrap' }}>{subject.version.text}</p>
    {hash && !count && <small>Original clip unavailable</small>}
    {hash && Array.from({ length: count }, (_, i) => <video key={i} controls playsInline preload="none"
      style={{ width: '100%' }} src={apiUrl(TINSNIPS_API_BASE + '/media/' + hash + '/remake-' + i)} />)}
  </>
}

function Ready({ subject }: { subject: FeedbackSubject }) {
  const [show, setShow] = useState(false)
  return <>
    <button type="button" className="mint" aria-expanded={show} onClick={() => setShow(!show)}>
      Remake ready · {show ? 'Hide' : 'View'} new version
    </button>
    {show && <div className="remade">
      <VersionContent subject={subject} />
      <Feedback subject={subject} />
    </div>}
  </>
}
