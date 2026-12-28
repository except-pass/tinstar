import { VoiceQueue } from './voiceQueue'
import { apiFetch } from '../../apiClient'
import { TINSNIPS_API_BASE } from '../../shared/tinsnipsApi'
import {
  applyFeedback, emptyFeedback, feedbackRequest, feedbackState,
  type FeedbackChange, type FeedbackEvent, type FeedbackState, type FeedbackSubject,
} from '../../shared/snipFeedback'
import { newOperationId } from './operationId'

type Pending = { subject: FeedbackSubject; event: FeedbackEvent; at: number }
type View = FeedbackState & { status: '' | 'Saving…' | 'Error' }

export class FeedbackQueue {
  readonly voice = new VoiceQueue()
  private readonly scope: 'isolated' | 'live'
  private readonly prefix: string
  private pending: Pending[] = []
  private saved = new Map<string, FeedbackState>()
  private listeners = new Set<() => void>()
  private failed = new Set<string>()
  private active = false
  private sending = false
  private timer?: number
  private draft?: Pending

  constructor(sample: boolean) {
    this.scope = sample ? 'isolated' : 'live'
    this.prefix = 'tinsnips.feedback.' + this.scope + '.'
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (!key?.startsWith(this.prefix)) continue
        try {
          const record = JSON.parse(localStorage.getItem(key)!)
          const parsed = feedbackRequest.safeParse(record)
          if (parsed.success && parsed.data.scope === this.scope && parsed.data.events[0]) {
            this.pending.push({ subject: parsed.data.subject, event: parsed.data.events[0], at: record.at })
          }
        } catch { /* A corrupt entry must not strand other cards. */ }
      }
    } catch { /* The browser may disallow storage. Still try the network. */ }
    this.pending.sort((a, b) => a.at - b.at)
  }

  start() {
    const stopVoice = typeof indexedDB !== 'undefined' ? this.voice.start(this.scope) : undefined
    this.active = true
    window.addEventListener('online', this.flush)
    this.flush()
    return () => {
      stopVoice?.()
      this.active = false
      window.clearTimeout(this.timer)
      window.removeEventListener('online', this.flush)
    }
  }

  watch(subject: FeedbackSubject, notify: () => void) {
    this.listeners.add(notify)
    const controller = new AbortController()
    const read = () => {
      void this.request(subject, [], controller.signal).catch(() => {
        if (!controller.signal.aborted) this.error(subject)
      })
    }
    read()
    const timer = window.setInterval(() => {
      if (this.view(subject).remake?.state === 'requested' && !document.hidden) read()
    }, 10000)
    window.addEventListener('online', read)
    return () => {
      window.clearInterval(timer)
      controller.abort()
      this.listeners.delete(notify)
      window.removeEventListener('online', read)
      this.flush()
    }
  }

  view(subject: FeedbackSubject): View {
    const key = JSON.stringify(subject)
    let state = this.saved.get(key) ?? emptyFeedback
    let dirty = false
    for (const item of this.pending) {
      if (JSON.stringify(item.subject) !== key) continue
      state = applyFeedback(state, item.event)
      dirty = true
    }
    return { ...state, status: this.failed.has(key) ? 'Error' : dirty ? 'Saving…' : '' }
  }

  private notify() {
    this.listeners.forEach(listener => listener())
  }

  private error(subject: FeedbackSubject) {
    this.failed.add(JSON.stringify(subject))
    this.notify()
  }

  private async request(subject: FeedbackSubject, events: FeedbackEvent[], signal?: AbortSignal) {
    const response = await apiFetch(TINSNIPS_API_BASE + '/feedback', {
      method: 'POST',
      headers: { 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: this.scope, subject, events }),
      signal: signal ?? AbortSignal.timeout(15000),
    })
    if (!response.ok) throw new Error(response.statusText)
    const state = feedbackState.parse((await response.json()).data)
    const key = JSON.stringify(subject)
    // A mount read can finish after a newer write.
    if (state.seq >= (this.saved.get(key)?.seq ?? 0)) this.saved.set(key, state)
    this.failed.delete(key)
    this.notify()
  }

  add(subject: FeedbackSubject, change: FeedbackChange) {
    // Only revise text that has never been sent. Retries must keep their original payload and ID.
    let item = this.draft
    if (item && change.kind === 'text' && item.subject === subject) {
      item.event = { ...change, event_id: item.event.event_id }
    } else {
      item = {
        subject, at: Math.max(Date.now(), (this.pending.at(-1)?.at ?? 0) + 1),
        event: { ...change, event_id: newOperationId() },
      }
      this.pending.push(item)
    }
    try {
      localStorage.setItem(this.prefix + item.event.event_id, JSON.stringify({
        scope: this.scope, subject, events: [item.event], at: item.at,
      }))
    } catch { this.error(subject) }
    this.notify()
    if (change.kind === 'text') {
      this.draft = item
      window.clearTimeout(this.timer)
      this.timer = window.setTimeout(this.flush, 400)
    } else this.flush()
  }

  // One outstanding write leaves the browser's other connections free for review.
  flush = () => {
    this.draft = undefined
    if (this.sending || !this.pending.length) return
    window.clearTimeout(this.timer)
    this.sending = true
    const { subject } = this.pending[0]!
    const events: FeedbackEvent[] = []
    for (const item of this.pending) {
      if (JSON.stringify(item.subject) !== JSON.stringify(subject)) break
      events.push(item.event)
    }
    void this.request(subject, events).then(() => {
      this.pending.splice(0, events.length)
      for (const event of events) {
        try { localStorage.removeItem(this.prefix + event.event_id) } catch { /* Replay is idempotent. */ }
      }
      this.sending = false
      this.notify()
      this.flush()
    }, () => {
      this.sending = false
      this.error(subject)
      if (this.active) this.timer = window.setTimeout(this.flush, 5000)
    })
  }
}
