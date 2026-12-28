import { VoiceQueue } from './voiceQueue'
import { apiFetch } from '../../apiClient'
import { TINSNIPS_API_BASE } from '../../shared/tinsnipsApi'
import {
  applyFeedback, automaticTranscript, emptyFeedback, feedbackRequest, feedbackState, feedbackSubject,
  type FeedbackChange, type FeedbackEvent, type FeedbackState, type FeedbackSubject,
} from '../../shared/snipFeedback'
import { newOperationId } from './operationId'

export const feedbackTextLimit = 100_000
const maxBytes = 1_000_000
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
type Pending = { subject: FeedbackSubject; event?: FeedbackEvent; at: number; storageId: string; onSaved?: () => void }
type View = FeedbackState & { status: '' | 'Saving…' | 'Error' | 'Feedback too large' }

export class FeedbackQueue {
  readonly voice = new VoiceQueue({
    refresh: async subject => {
      await this.request(subject, [])
      this.receipt(subject)
    },
    collect: (job, saved) => {
      const event = automaticTranscript(job.id, job.draft!)
      if (job.draftRevision) event.payload.revision = job.draftRevision
      this.add(job.subject, event, saved)
    },
  })
  private receipts = new Map<string, number>()

  recentlySaved(subject: FeedbackSubject) {
    return this.receipts.has(JSON.stringify(subject))
  }

  private receipt(subject: FeedbackSubject) {
    const key = JSON.stringify(subject)
    window.clearTimeout(this.receipts.get(key))
    this.receipts.set(key, window.setTimeout(() => {
      this.receipts.delete(key)
      this.notify()
    }, 1800))
  }
  private readonly scope: 'isolated' | 'live'
  private readonly prefix: string
  private pending: Pending[] = []
  private saved = new Map<string, FeedbackState>()
  private listeners = new Set<() => void>()
  private failed = new Set<string>()
  private rejected = new Map<string, Pending>()
  private oversized = new Set<string>()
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
          if (parsed.success && parsed.data.scope === this.scope) {
            const { subject, events: [event] } = parsed.data
            if (event?.kind === 'transcript' && !this.fits(subject, [event])) continue
            this.pending.push({ subject, event, at: record.at, storageId: key.slice(this.prefix.length) })
          }
        } catch { /* A corrupt entry must not strand other cards. */ }
      }
    } catch { /* The browser may disallow storage. Still try the network. */ }
    for (const { subject, event } of this.pending) {
      if (event?.kind === 'transcript') this.voice.subjects.set(JSON.stringify(subject), subject)
    }
    this.pending.sort((a, b) => a.at - b.at)
  }

  start() {
    const stopVoice = 'indexedDB' in globalThis || typeof MediaRecorder !== 'undefined'
      ? this.voice.start(this.scope) : undefined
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

  watchInbox = () => {
    let controller: AbortController | undefined
    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      try {
        const response = await apiFetch(TINSNIPS_API_BASE + '/transcripts?scope=' + this.scope, {
          headers: { 'X-Tinstar-UI': '1' }, cache: 'no-store', signal,
        })
        if (!response.ok) return
        const rows = (await response.json()).data
        if (signal.aborted) return
        const subjects = new Map<string, FeedbackSubject>()
        for (const row of rows) {
          const subject = feedbackSubject.parse(row.subject)
          const key = JSON.stringify(subject)
          this.remember(key, feedbackState.parse(row.state))
          subjects.set(key, subject)
        }
        for (const { subject, event } of this.pending) {
          if (event?.kind === 'transcript') subjects.set(JSON.stringify(subject), subject)
        }
        for (const { subject, action } of this.voice.jobs) {
          if (action !== 'cancel' && action !== 'ack') subjects.set(JSON.stringify(subject), subject)
        }
        this.voice.subjects = subjects
        this.notify()
      } catch { /* Offline. Keep local drafts available. */ }
    }
    void load()
    window.addEventListener('online', load)
    return () => {
      controller?.abort()
      window.removeEventListener('online', load)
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
    const display = { subject, storageId: newOperationId(), at: Date.now() }
    if (this.fits(subject, [])) {
      this.persist(display)
      void this.request(subject, []).then(() => this.remove(display), () => {
        this.pending.push(display)
        this.flush()
      })
    } else this.tooLarge(subject)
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
      if (!item.event || JSON.stringify(item.subject) !== key) continue
      state = applyFeedback(state, item.event)
      dirty = true
    }
    const rejected = this.rejected.get(key)?.event
    if (rejected) state = applyFeedback(state, rejected)
    return { ...state, status: this.oversized.has(key) ? 'Feedback too large' : this.failed.has(key) ? 'Error' : dirty ? 'Saving…' : '' }
  }

  private notify() {
    this.voice.notify()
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
    this.remember(key, state)
    this.failed.delete(key)
    this.notify()
  }

  private remember(key: string, state: FeedbackState) {
    if (state.seq >= (this.saved.get(key)?.seq ?? 0)) this.saved.set(key, state)
  }

  private fits(subject: FeedbackSubject, events: FeedbackEvent[]) {
    return bytes({ scope: this.scope, subject, events }) <= maxBytes
  }

  private tooLarge(subject: FeedbackSubject) {
    this.oversized.add(JSON.stringify(subject))
    this.notify()
  }

  private persist(item: Pending) {
    try {
      localStorage.setItem(this.prefix + item.storageId, JSON.stringify({
        scope: this.scope, subject: item.subject, events: item.event ? [item.event] : [], at: item.at,
      }))
      return true
    } catch {
      this.error(item.subject)
      return false
    }
  }

  private remove(item: Pending) {
    try { localStorage.removeItem(this.prefix + item.storageId) } catch { /* Replay is idempotent. */ }
  }

  add(subject: FeedbackSubject, change: FeedbackChange, onSaved?: () => void) {
    const key = JSON.stringify(subject)
    const rejected = this.rejected.get(key)
    const previous = rejected ?? (this.draft?.subject === subject ? this.draft : undefined)
    const sameField = previous?.event?.kind === change.kind && (change.kind !== 'transcript' ||
      (previous.event.kind === 'transcript' && previous.event.payload.job_id === change.payload.job_id))
    const draft = sameField ? previous : undefined
    const id = newOperationId()
    const event: FeedbackEvent = change.kind === 'transcript' && change.payload.state === 'automatic' && change.payload.revision === undefined
      ? automaticTranscript(change.payload.job_id, change.payload.text) : { ...change, event_id: id }
    if (event.kind === 'text' && draft?.event?.kind === 'text') {
      const edit = draft.event.payload.edit
      event.payload = { text: event.payload.text, edit: {
        id: edit?.id ?? draft.event.event_id, revision: (edit?.revision ?? 0) + 1,
      } }
    }
    if ((change.kind === 'text' && change.payload.text.length > feedbackTextLimit) || !this.fits(subject, [event])) {
      return this.tooLarge(subject)
    }
    if (rejected && draft === rejected) this.rejected.delete(key)
    if (!this.rejected.has(key)) this.oversized.delete(key)
    const item: Pending = { subject, storageId: id, event, onSaved, at: draft?.at ?? Math.max(Date.now(), (this.pending.at(-1)?.at ?? 0) + 1) }
    if (draft) this.pending[this.pending.indexOf(draft)] = item
    else this.pending.push(item)
    if (this.persist(item)) {
      if (draft) this.remove(draft)
    } else {
      if (draft) item.storageId = draft.storageId
    }
    this.notify()
    if (change.kind === 'text' || (change.kind === 'transcript' && change.payload.state === 'confirmed')) {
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
    const start = this.pending.findIndex(item => !this.rejected.has(JSON.stringify(item.subject)))
    if (start < 0) return
    const { subject } = this.pending[start]!
    const events: FeedbackEvent[] = []
    const key = JSON.stringify(subject)
    let size = bytes({ scope: this.scope, subject, events })
    let count = 0
    for (let i = start; i < this.pending.length; i++) {
      const item = this.pending[i]!
      if (JSON.stringify(item.subject) !== key) break
      const extra = item.event ? bytes(item.event) + Number(events.length > 0) : 0
      if (size + extra > maxBytes) break
      size += extra
      if (item.event) events.push(item.event)
      count++
    }
    if (!count) {
      this.rejected.set(key, this.pending[start]!)
      this.tooLarge(subject)
      queueMicrotask(this.flush)
      return
    }
    this.sending = true
    void this.request(subject, events).then(() => {
      if (events.length) this.receipt(subject)
      for (const item of this.pending.splice(start, count)) {
        this.remove(item)
        item.onSaved?.()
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
