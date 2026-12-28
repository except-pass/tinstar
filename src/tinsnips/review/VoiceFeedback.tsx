import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { voiceBytes, voiceModel } from '../../shared/snipVoice'
import type { FeedbackQueue } from './feedbackQueue'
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

function Pending({ queue, job }: { queue: FeedbackQueue; job: VoiceJob }) {
  const silent = job.draft !== undefined && !job.draft.trim()
  function discard() {
    // The server may already have committed a result since our last poll.
    if (!silent) queue.add(job.subject, { kind: 'transcript', payload: {
      job_id: job.id, model: voiceModel, text: '', state: 'deleted', revision: Date.now(),
    } })
    queue.voice.cancel(job)
  }
  return <div className="voice-actions">
    <small role="status">{job.failed ? 'Transcription failed. Recording kept until retry succeeds or you delete it.'
      : silent ? 'No speech detected' : 'Waiting for transcript…'}</small>
    {job.failed && <button type="button" onClick={() => queue.voice.retry(job)}>Retry</button>}
    <button type="button" onClick={discard}>{silent ? 'Dismiss' : 'Delete'}</button>
  </div>
}

function Transcript({ queue, subject }: Props) {
  const { transcript, status } = queue.view(subject)
  if (!transcript || transcript.state === 'deleted') return null
  function edit(text: string, remove = false) {
    if (!transcript) return
    queue.add(subject, { kind: 'transcript', payload: {
      ...transcript, text, state: remove ? 'deleted' : 'confirmed',
      revision: Math.max(Date.now(), (transcript.revision ?? 0) + 1),
    } })
  }
  return <div className="voice-actions">
    <label>Transcript
      <textarea rows={3} value={transcript.text} onChange={event => edit(event.target.value)} onBlur={queue.flush} />
    </label>
    {queue.oversizedTranscript(subject) && <small role="alert">Shorten the transcript to send it.</small>}
    <small role="status">{status || (queue.recentlySaved(subject) ? 'Saved' : '')}</small>
    <button type="button" onClick={() => edit('', true)}>Delete transcript</button>
  </div>
}

function pending(job: VoiceJob) {
  return job.action !== 'cancel' && (job.draft === undefined ? job.action !== 'ack' : !job.draft.trim())
}

export function VoiceFeedback({ queue, subject, onRecording }: Props) {
  const { voice } = queue
  useSyncExternalStore(voice.subscribe, voice.snapshot)
  const jobs = voice.jobs.filter(job => pending(job) && JSON.stringify(job.subject) === JSON.stringify(subject))
  return <>
    {jobs.length ? jobs.map(job => <Pending key={job.id} queue={queue} job={job} />) :
      <Recorder subject={subject} queue={queue} onRecording={onRecording} />}
    {voice.storageError && <small role="alert">Browser storage unavailable. Keep this page open.</small>}
    <Transcript queue={queue} subject={subject} />
  </>
}

// Accepted cards can leave the review list before the transcript arrives.
export function VoiceInbox({ queue }: { queue: FeedbackQueue }) {
  const { voice } = queue
  useSyncExternalStore(voice.subscribe, voice.snapshot)
  useEffect(queue.watchInbox, [queue])
  const jobs = voice.jobs.filter(pending)
  const subjects = [...voice.subjects.values()].filter(subject => {
    const transcript = queue.view(subject).transcript
    return transcript && transcript.state !== 'deleted'
  })
  const count = jobs.length + subjects.length
  if (!count) return null
  const title = (subject: FeedbackSubject) => subject.type === 'group' ? subject.topic : subject.version.card_key
  return <details className="feedback">
    <summary>Spoken feedback ({count})</summary>
    {jobs.map(job => <div key={job.id}>
      <strong>{title(job.subject)}</strong>
      <Pending queue={queue} job={job} />
    </div>)}
    {subjects.map(subject => <div key={JSON.stringify(subject)}>
      <strong>{title(subject)}</strong>
      <Transcript queue={queue} subject={subject} />
    </div>)}
  </details>
}
