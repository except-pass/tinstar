import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { voiceBytes, voiceModel } from '../../shared/snipVoice'
import type { FeedbackQueue } from './feedbackQueue'
import { Icon } from './icons'
import type { VoiceJob } from './voiceQueue'

type Props = { queue: FeedbackQueue; subject: FeedbackSubject }

function Recorder({ queue, subject }: Props) {
  const session = useRef<{ stop?: () => void; cancel?: () => void } | null>(null)
  const [state, setState] = useState<'asking' | 'recording' | 'idle'>('idle')
  const [error, setError] = useState('')
  useEffect(() => () => {
    session.current?.cancel?.()
    session.current = null
  }, [])

  function cancel() {
    session.current?.cancel?.()
    session.current = null
    setState('idle')
  }

  async function start() {
    setError('')
    setState('asking')
    const current: NonNullable<typeof session.current> = {}
    session.current = current
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const release = () => stream.getTracks().forEach(track => track.stop())
      if (session.current !== current) return release()
      current.cancel = release
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type))
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      const started = Date.now()
      const chunks: Blob[] = []
      let bytes = 0
      const timer = window.setTimeout(() => current.stop?.(), 300000)
      current.stop = () => {
        window.clearTimeout(timer)
        if (recorder.state !== 'inactive') recorder.stop()
        release()
      }
      current.cancel = current.stop
      recorder.ondataavailable = event => {
        bytes += event.data.size
        if (bytes <= voiceBytes) chunks.push(event.data)
        else current.stop?.()
      }
      recorder.onerror = () => {
        if (session.current !== current) return
        cancel()
        setError('Recording failed. Try again.')
      }
      recorder.onstop = () => {
        window.clearTimeout(timer)
        release()
        if (session.current !== current) return
        session.current = null
        setState('idle')
        if (!bytes || bytes > voiceBytes) setError('Try a shorter recording with sound.')
        else queue.voice.record(subject, new Blob(chunks, { type: recorder.mimeType }), started)
      }
      recorder.start(1000)
      setState('recording')
    } catch {
      if (session.current !== current) return
      cancel()
      setError('Microphone unavailable. Check permission and try again.')
    }
  }

  if (!queue.voice.enabled || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return null
  return <div className="voice-actions">
    {error && <small role="status">{error}</small>}
    {state === 'idle' ? <button type="button" onClick={start}><Icon id="microphone" />Speak feedback</button> : <>
      <small role="status">{state === 'asking' ? 'Requesting microphone…' : '🔴 Recording'}</small>
      {state === 'recording' && <button type="button" onClick={() => session.current?.stop?.()}>Stop recording</button>}
      <button type="button" onClick={cancel}>Cancel</button>
    </>}
  </div>
}

function Draft({ queue, job }: { queue: FeedbackQueue; job: VoiceJob }) {
  const { voice } = queue
  const { draft, subject } = job
  function confirm() {
    if (!draft?.trim()) return
    queue.add(subject, { kind: 'transcript', payload: {
      text: draft.trim(), state: 'confirmed', job_id: job.id, model: voiceModel,
    } })
    voice.cancel(job)
  }
  return <div className="voice-actions">
    {draft === undefined ? <>
      <small role="status">{job.failed ? 'Transcription failed' : 'Waiting for transcript…'}</small>
      {job.failed && <button type="button" onClick={() => voice.retry(job)}>Retry</button>}
    </> : <>
      <label><strong>Transcript draft</strong>
        <textarea rows={3} value={draft} onChange={event => voice.edit(job, event.target.value)} />
      </label>
      <small role="status">{draft ? 'Ready for review' : 'No speech detected'}</small>
      <button type="button" disabled={!draft.trim()} onClick={confirm}>Confirm transcript</button>
    </>}
    <button type="button" onClick={() => voice.cancel(job)}>Cancel</button>
  </div>
}

export function VoiceFeedback({ queue, subject }: Props) {
  const { voice } = queue
  useSyncExternalStore(voice.subscribe, voice.snapshot)
  const jobs = voice.jobs.filter(job => job.action !== 'cancel' && JSON.stringify(job.subject) === JSON.stringify(subject))
  const confirmed = queue.view(subject).transcript
  return <>
    {jobs.length ? jobs.map(job => <Draft key={job.id} queue={queue} job={job} />) :
      <Recorder subject={subject} queue={queue} />}
    {voice.storageError && <small role="alert">Browser storage unavailable. Keep this page open.</small>}
    {confirmed && <small>Confirmed transcript · {confirmed.text}</small>}
  </>
}

// Accepted cards can leave the review list before the transcript arrives.
export function VoiceInbox({ queue }: { queue: FeedbackQueue }) {
  const { voice } = queue
  useSyncExternalStore(voice.subscribe, voice.snapshot)
  const jobs = voice.jobs.filter(job => job.action !== 'cancel')
  if (!jobs.length) return null
  return <details className="feedback">
    <summary>Spoken feedback ({jobs.length})</summary>
    {jobs.map(job => <div key={job.id}>
      <strong>{job.subject.type === 'group' ? job.subject.topic : job.subject.version.card_key}</strong>
      <Draft queue={queue} job={job} />
    </div>)}
  </details>
}
