import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { voiceBytes } from '../../shared/snipVoice'
import type { FeedbackQueue } from './feedbackQueue'
import { Icon } from './icons'

type Props = { queue: FeedbackQueue; subject: FeedbackSubject; onRecording?: (active: boolean) => void }

export function VoiceFeedback({ queue, subject, onRecording }: Props) {
  useSyncExternalStore(queue.voice.subscribe, queue.voice.snapshot)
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

  if (state === 'idle' && (!queue.voice.enabled || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')) {
    return <VoiceWarning queue={queue} />
  }
  return <div className="voice-actions">
    <VoiceWarning queue={queue} />
    {error && <small role="status">{error}</small>}
    {state === 'idle' ? <button type="button" onClick={start}><Icon id="microphone" />Speak feedback</button> : <>
      <small role="status">{state === 'asking' ? 'Requesting microphone…' : '🔴 Recording'}</small>
      {state === 'recording' && <button type="button" onClick={() => session.current?.stop?.()}>Stop recording</button>}
      <button type="button" onClick={cancel}>Cancel</button>
    </>}
  </div>
}

export function VoiceWarning({ queue }: { queue: FeedbackQueue }) {
  const { voice } = queue
  useSyncExternalStore(voice.subscribe, voice.snapshot)
  return voice.failed ? <small role="alert">A spoken comment is not saved yet. It is kept and tried again.</small> : null
}
