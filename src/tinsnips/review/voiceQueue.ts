import { apiFetch } from '../../apiClient'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import type { VoiceResult } from '../../shared/snipVoice'
import { TINSNIPS_API_BASE } from '../../shared/tinsnipsApi'

export interface VoiceJob {
  id: string
  revision?: string
  subject: FeedbackSubject
  audio?: Blob
  draft?: string
  draftRevision?: number
  failed?: boolean
  action?: 'cancel' | 'ack' | 'retry'
}

export function voiceStore(scope: string) {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('tinsnips.voice.' + scope, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('jobs', { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  async function transaction<T>(run: (store: IDBObjectStore) => IDBRequest<T>) {
    const db = await database
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction('jobs', 'readwrite')
      const request = run(tx.objectStore('jobs'))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error)
    })
  }
  return {
    all: (): Promise<VoiceJob[]> => transaction(store => store.getAll()),
    async change(id: string, update: (current?: VoiceJob) => VoiceJob | undefined) {
      let current: VoiceJob | undefined
      await transaction(store => {
        const read = store.get(id)
        read.onsuccess = () => {
          const stored = read.result
          current = update(stored)
          if (current === stored) return
          if (current) store.put(current)
          else store.delete(id)
        }
        return read
      })
      return current
    },
  }
}

async function request(path: string, job?: VoiceJob, signal = AbortSignal.timeout(60000), scope = 'live') {
  // A subject can contain a whole group of summaries, too large for HTTP headers.
  const headers = new Headers({ 'X-Tinstar-UI': '1' })
  let body: Blob | undefined
  if (job?.audio) {
    const subject = new Blob([JSON.stringify(job.subject)])
    headers.set('X-Voice-Scope', scope)
    headers.set('X-Voice-Subject-Bytes', String(subject.size))
    body = new Blob([subject, job.audio])
  }
  const response = await apiFetch(TINSNIPS_API_BASE + '/voice' + path, {
    method: body || job?.action ? 'POST' : 'GET', body,
    mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers, signal, keepalive: !!body && body.size < 60000,
  })
  if (response.status === 413) return { state: 'rejected' }
  if (!response.ok) throw new Error('Speech unavailable')
  return (await response.json()).data
}

// Lives above the card, so navigation never changes the destination of a result.
export class VoiceQueue {
  jobs: VoiceJob[] = []
  enabled = false
  storageError = false
  private store?: ReturnType<typeof voiceStore>
  private scope = 'live'
  private queued = new WeakSet<VoiceJob>()
  subjects = new Map<string, FeedbackSubject>()

  constructor(private feedback: {
    collect: (job: VoiceJob, saved: () => void) => void
    refresh: (subject: FeedbackSubject) => Promise<void>
  }) {}

  private unsaved = new WeakMap<VoiceJob, Pick<VoiceJob, 'id' | 'revision'> | undefined>()
  private busy = new Map<string, AbortController>()
  private uploading = 0
  private listeners = new Set<() => void>()
  private revision = 0

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  snapshot = () => this.revision
  notify() {
    this.revision++
    this.listeners.forEach(listener => listener())
  }

  start(scope: string, store = voiceStore(scope)) {
    this.scope = scope
    this.store = store
    let active = true
    const discover = () => {
      void request('').then(data => {
        this.enabled = data.enabled
        this.notify()
      }).catch(() => { /* Offline. Existing recordings can still be reviewed. */ })
    }
    discover()
    void store.all().then(jobs => {
      if (!active) return
      this.jobs = jobs.filter(job => !this.jobs.some(item => item.id === job.id)).concat(this.jobs)
      this.tick()
      this.notify()
    }).catch(() => this.warn())
    const timer = window.setInterval(this.tick, 5000)
    window.addEventListener('online', discover)
    window.addEventListener('online', this.tick)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('online', discover)
      window.removeEventListener('online', this.tick)
    }
  }

  private warn() {
    this.storageError = true
    this.notify()
  }

  private display(id: string, job?: VoiceJob) {
    this.jobs = this.jobs.filter(item => item.id !== id)
    if (job) this.jobs = [...this.jobs, job].sort((a, b) => a.id.localeCompare(b.id))
    this.notify()
  }

  private async change(previous: VoiceJob | undefined, next: VoiceJob | undefined, checkOnly = false) {
    const id = (previous ?? next!).id
    if (this.jobs.find(item => item.id === id) !== previous) return false
    if (next && previous !== next) next.revision = crypto.randomUUID()
    if (previous !== next) this.display(id, next)
    const baseline = () => previous && this.unsaved.has(previous) ? this.unsaved.get(previous) : previous
    try {
      let matched = false
      const current = await this.store!.change(id, stored => {
        const committed = stored?.id === previous?.id && stored?.revision === previous?.revision
        const expected = baseline()
        matched = committed || (stored?.id === expected?.id && stored?.revision === expected?.revision)
        if (!matched || checkOnly || (previous === next && committed)) return stored
        if (next) this.unsaved.set(next, stored && { id, revision: stored.revision })
        return next
      })
      if (matched && next && !checkOnly) this.unsaved.delete(next)
      if (this.jobs.find(item => item.id === id) !== next) return false
      if (matched) return true
      this.display(id, current)
    } catch {
      if (next && previous !== next && !this.unsaved.has(next)) {
        const expected = baseline()
        this.unsaved.set(next, expected && { id, revision: expected.revision })
      }
      this.warn()
      if (next && previous === next && this.jobs.includes(next) && !baseline()) {
        return checkOnly || !!next.action
      }
    }
    return false
  }

  record(subject: FeedbackSubject, audio: Blob, started: number) {
    const job = { subject, id: started + '-' + crypto.randomUUID(), audio }
    void this.change(undefined, job)
    void this.sync(job)
  }

  async cancel(job: VoiceJob) {
    if (!await this.change(job, { id: job.id, subject: job.subject, action: 'cancel' })) return false
    this.busy.get(job.id)?.abort()
    this.tick()
    return true
  }

  retry(job: VoiceJob) {
    void this.change(job, { ...job, failed: false, action: job.audio ? undefined : 'retry' }).then(this.tick)
  }

  private async collect(job: VoiceJob) {
    if (this.queued.has(job) || !job.draft?.trim()) return
    this.queued.add(job)
    if (!await this.change(job, job, true)) {
      this.queued.delete(job)
      return
    }
    this.subjects.set(JSON.stringify(job.subject), job.subject)
    this.feedback.collect(job, () => {
      // Legacy jobs may still have a server draft. Only acknowledge a durable save.
      void this.change(job, { id: job.id, subject: job.subject, action: 'ack' }).then(this.tick)
    })
  }

  private tick = () => {
    for (const job of this.jobs) {
      if (job.draft !== undefined) {
        void this.collect(job)
      } else if (!this.busy.has(job.id) && !job.failed) {
        // Leave connections available for Accept during an offline backlog.
        if (job.action !== 'cancel' && (this.busy.size >= 2 || (this.uploading && job.audio))) continue
        void this.sync(job)
      }
    }
  }

  private async sync(job: VoiceJob) {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 60000)
    this.busy.set(job.id, controller)
    if (job.audio) this.uploading++
    try {
      // Do not send a superseded action from another tab.
      if (job.action && !await this.change(job, job)) return
      const result: VoiceResult = await request('/' + job.id + (job.action ? '/' + job.action : ''), job, controller.signal, this.scope)
      if (!this.jobs.includes(job)) return
      if (job.action === 'cancel' || job.action === 'ack' || result.state === 'expired') {
        await this.change(job, undefined)
      } else if (result.state === 'saved') {
        await this.feedback.refresh(job.subject)
        this.subjects.set(JSON.stringify(job.subject), job.subject)
        await this.change(job, undefined)
      } else if (result.state === 'ready' || result.state === 'silent') {
        const next = { id: job.id, subject: job.subject, draft: result.state === 'ready' ? result.text : '' }
        await this.change(job, next)
        if (this.jobs.includes(next)) void this.collect(next)
      } else if (result.state !== 'waiting' || job.audio || job.action) {
        // A rejected upload still needs its local audio for a retry.
        await this.change(job, { id: job.id, subject: job.subject, failed: result.state !== 'waiting',
          audio: result.state === 'rejected' ? job.audio : undefined })
      }
    } catch { /* Busy or offline. Retry with the same ID and body. */ }
    finally {
      window.clearTimeout(timer)
      if (job.audio) this.uploading--
      this.busy.delete(job.id)
      if (this.jobs.some(item => item.id === job.id && item !== job && (item.action === 'cancel' || (job.action !== 'ack' && item.action === 'ack')))) this.tick()
    }
  }
}
