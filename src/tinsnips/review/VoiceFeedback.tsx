import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { voiceBytes, voiceModel } from '../../shared/snipVoice'
import { feedbackTextLimit, type FeedbackQueue } from './feedbackQueue'
import { Icon } from './icons'
import type { VoiceJob } from './voiceQueue'

type Props = { queue: FeedbackQueue; subject: FeedbackSubject; onRecording?: (active: boolean) => void }

function Recorder({ queue, subject, onRecording }: Props) {
  const session = useRef<{ stop?: () => void; cancel?: () => void } | null>(null)
  const [state, setState] = useState<'asking' | 'recording' | 'idle'>('idle')
  const [error, setError] = useState('')
  useEffect(() => () => {
    if (session.current?.stop) session.current.stop()
    else session.current = null
    onRecording?.(false)
  }, [onRecording])

  function cancel() {
    const current = session.current
    session.current = null
    current?.cancel?.()
    onRecording?.(false)
    setState('idle')
  }

  async function start() {
    setError('')
    onRecording?.(true)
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
        onRecording?.(false)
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
  async function confirm() {
    const confirmedAt = Date.now()
    if (!draft?.trim() || !await voice.isCurrent(job)) return
    queue.add(subject, { kind: 'transcript', payload: {
      text: draft.trim(), state: 'confirmed', job_id: job.id, model: voiceModel, revision: voice.confirmationRevision(job, confirmedAt),
    } }, () => {
      const current = voice.jobs.find(item => item.id === job.id)
      if (current && current.draft === draft) voice.cancel(current)
    })
  }
  return <div className="voice-actions">
    {draft === undefined ? <>
      <small role="status">{job.failed ? 'Transcription failed' : 'Waiting for transcript…'}</small>
      {job.failed && <button type="button" onClick={() => voice.retry(job)}>Retry</button>}
    </> : <>
      <label><strong>Transcript draft</strong>
        <textarea maxLength={feedbackTextLimit} rows={3} value={draft} onChange={event => voice.edit(job, event.target.value)} />
      </label>
      <small role="status">{draft ? 'Ready for review' : 'No speech detected'}</small>
      {draft.length > feedbackTextLimit && <small role="alert">Shorten the transcript before confirming.</small>}
      <button type="button" disabled={!draft.trim() || draft.length > feedbackTextLimit} onClick={confirm}>Confirm transcript</button>
    </>}
    <button type="button" onClick={() => voice.cancel(job)}>Cancel</button>
  </div>
}

function ShortenTranscript({ queue, subject, transcript }: Props & {
  transcript: NonNullable<ReturnType<FeedbackQueue['oversizedTranscript']>>
}) {
  const [text, setText] = useState(transcript.text)
  return <label>Shorten the transcript to send it
    <textarea rows={3} value={text} onChange={event => setText(event.target.value)} />
    <button type="button" disabled={!text.trim() || text.length > feedbackTextLimit}
      onClick={() => queue.add(subject, { kind: 'transcript', payload: {
        ...transcript, text: text.trim(), revision: (transcript.revision ?? 0) + 1,
      } })}>
      Confirm transcript
    </button>
  </label>
}

export function VoiceFeedback({ queue, subject, onRecording }: Props) {
  const { voice } = queue
  useSyncExternalStore(voice.subscribe, voice.snapshot)
  const jobs = voice.jobs.filter(job => job.action !== 'cancel' && JSON.stringify(job.subject) === JSON.stringify(subject))
  const rejected = queue.oversizedTranscript(subject)
  const confirmed = queue.view(subject).transcript
  return <>
    {jobs.length ? jobs.map(job => <Draft key={job.id} queue={queue} job={job} />) :
      <Recorder subject={subject} queue={queue} onRecording={onRecording} />}
    {voice.storageError && <small role="alert">Browser storage unavailable. Keep this page open.</small>}
    {rejected && <ShortenTranscript key={rejected.job_id} queue={queue} subject={subject} transcript={rejected} />}
    {confirmed && !rejected && <small>Confirmed transcript · {confirmed.text}</small>}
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
