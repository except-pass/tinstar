import { apiFetch } from '../../apiClient'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { TINSNIPS_API_BASE } from '../../shared/tinsnipsApi'

export interface VoiceJob {
  id: string
  subject: FeedbackSubject
  audio?: Blob
  draft?: string
  storageKey?: string
  failed?: boolean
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
    put: (job: VoiceJob) => transaction(store => store.put(job)),
    remove: (id: string) => transaction(store => store.delete(id)),
  }
}

async function request(path: string, job?: VoiceJob, scope = 'live') {
  // A subject can contain a whole group of summaries, too large for HTTP headers.
  const headers = new Headers({ 'X-Tinstar-UI': '1' })
  let body: Blob | undefined
  if (job?.audio) {
    const subject = new Blob([JSON.stringify(job.subject)])
    headers.set('X-Voice-Scope', scope)
    headers.set('X-Voice-Subject-Bytes', String(subject.size))
    body = new Blob([subject, job.audio])
  } else if (job?.draft) {
    headers.set('Content-Type', 'application/json')
    const payload = { job_id: job.id, text: job.draft, state: 'automatic' }
    body = new Blob([JSON.stringify({ scope, subject: job.subject, events: [
      { kind: 'transcript', event_id: 'voice:' + job.id, payload },
    ] })])
    path = '/feedback'
  }
  const response = await apiFetch(TINSNIPS_API_BASE + path, {
    method: body ? 'POST' : 'GET', body,
    mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers, signal: AbortSignal.timeout(60000), keepalive: !!body && body.size < 60000,
  })
  if (!response.ok) throw new Error('Speech unavailable')
  const result = await response.json()
  if (result.ok === false) throw new Error('Speech unavailable')
  return result.data
}

// Lives above the card, so navigation never changes the destination of a result.
export class VoiceQueue {
  enabled = false
  private serverFailed = false
  private jobs = new Map<string, VoiceJob>()
  private deleted = new Set<string>()
  private busy = new Set<string>()
  private store?: ReturnType<typeof voiceStore>
  private scope = 'live'

  get hasJobs() { return this.jobs.size > 0 }

  discard(id: string) {
    this.deleted.add(id)
  }

  restore(storageKey: string, subject: FeedbackSubject, id: string, draft: string) {
    if (this.deleted.has(id)) {
      try { localStorage.removeItem(storageKey) } catch {}
      return
    }
    this.jobs.set(storageKey, { id, subject, draft, storageKey })
  }

  get failed() {
    return this.serverFailed || [...this.jobs.values()].some(job => job.failed)
  }

  private listeners = new Set<() => void>()
  private revision = 0

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  snapshot = () => this.revision
  private notify() {
    this.revision++
    this.listeners.forEach(listener => listener())
  }

  start(scope: string, store = voiceStore(scope)) {
    this.scope = scope
    this.store = store
    let active = true
    const poll = () => {
      void request('/voice').then(data => {
        if (!active) return
        this.enabled = data.enabled
        this.serverFailed = data.failed > 0
        this.notify()
      }).catch(() => { /* Keep the last known status offline. */ })
      this.retry()
    }
    poll()
    void store.all().then(jobs => {
      if (!active) return
      for (const job of jobs) {
        // Older pages also stored entries for jobs already handed to the server.
        if (!job.audio && (this.deleted.has(job.id) || !job.draft?.trim())) void store.remove(job.id).catch(() => {})
        else if (!this.jobs.has(job.id)) this.jobs.set(job.id, job)
      }
      this.notify()
      this.retry()
    }).catch(() => { /* Upload from memory if storage is unavailable. */ })
    const timer = window.setInterval(poll, 5000)
    window.addEventListener('online', poll)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('online', poll)
    }
  }

  record(subject: FeedbackSubject, audio: Blob, started: number) {
    const job = { subject, id: started + '-' + crypto.randomUUID(), audio }
    this.jobs.set(job.id, job)
    void this.persist(job)
    // Start immediately so small uploads can outlive the page.
    void this.upload(job)
  }

  private async persist(job: VoiceJob) {
    try {
      if (!this.store) throw new Error('Storage unavailable')
      await this.store.put(job)
    } catch {
      job.failed = true
      this.notify()
    }
  }

  private retry() {
    // Leave connections available for Accept during an offline backlog.
    if (this.busy.size) return
    const next = this.jobs.values().next().value
    if (next) void this.upload(next)
  }

  private async upload(job: VoiceJob) {
    const key = job.storageKey ?? job.id
    this.busy.add(key)
    try {
      await request('/voice/' + job.id, job, this.scope)
      this.jobs.delete(key)
      if (job.storageKey) localStorage.removeItem(job.storageKey)
      else void this.store?.remove(job.id).catch(() => { /* Replays use the same ID. */ })
    } catch {
      // Move a failed job behind the others so it cannot block later recordings.
      this.jobs.delete(key)
      this.jobs.set(key, job)
      if (!job.failed) {
        job.failed = true
        if (!job.storageKey) void this.persist(job)
      }
    } finally {
      this.busy.delete(key)
      this.notify()
    }
  }
}
