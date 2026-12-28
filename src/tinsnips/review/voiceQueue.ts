import { apiFetch } from '../../apiClient'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { voiceDay, type VoiceResult } from '../../shared/snipVoice'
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

async function request(path: string, job?: VoiceJob, signal = AbortSignal.timeout(60000)) {
  // A subject can contain a whole group of summaries, too large for HTTP headers.
  const headers = new Headers({ 'X-Tinstar-UI': '1' })
  let body: Blob | undefined
  if (job?.audio) {
    const subject = new Blob([JSON.stringify(job.subject)])
    headers.set('X-Voice-Subject-Bytes', String(subject.size))
    body = new Blob([subject, job.audio])
  }
  const response = await apiFetch(TINSNIPS_API_BASE + '/voice' + path, {
    method: body || job?.action ? 'POST' : 'GET', body,
    mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers, signal,
  })
  if (response.status === 413) return { state: 'failed' }
  if (!response.ok) throw new Error('Speech unavailable')
  return (await response.json()).data
}

// Lives above the card, so navigation never changes the destination of a result.
export class VoiceQueue {
  jobs: VoiceJob[] = []
  enabled = false
  storageError = false
  private store?: ReturnType<typeof voiceStore>
  private edited = new WeakSet<VoiceJob>()
  private unsaved = new WeakMap<VoiceJob, Pick<VoiceJob, 'id' | 'revision'> | undefined>()
  private busy = new Map<string, AbortController>()
  private uploading = false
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

  confirmationRevision(job: VoiceJob, confirmedAt: number) {
    return this.edited.has(job) ? confirmedAt : job.draftRevision ?? 0
  }

  isCurrent(job: VoiceJob) {
    return this.change(job, job, true)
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
        return checkOnly || next.action === 'cancel' || next.action === 'retry'
      }
    }
    return false
  }

  record(subject: FeedbackSubject, audio: Blob, started: number) {
    const job = { subject, id: started + '-' + crypto.randomUUID(), audio }
    void this.change(undefined, job).then(this.tick)
  }

  cancel(job: VoiceJob) {
    this.busy.get(job.id)?.abort()
    void this.change(job, { id: job.id, subject: job.subject, action: 'cancel' }).then(this.tick)
  }

  retry(job: VoiceJob) {
    void this.change(job, { ...job, failed: false, action: job.audio ? undefined : 'retry' }).then(this.tick)
  }

  edit(job: VoiceJob, draft: string) {
    const next = { ...job, draft, draftRevision: (job.draftRevision ?? 0) + 1 }
    this.edited.add(next)
    void this.change(job, next)
  }

  private tick = () => {
    for (const job of this.jobs) {
      if ((job.audio || job.failed) && Date.now() >= Number(job.id.slice(0, 13)) + voiceDay) {
        this.cancel(job)
      } else if (!this.busy.has(job.id) && !job.failed && (job.action || job.draft === undefined)) {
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
    if (job.audio) this.uploading = true
    try {
      // Acknowledge only after the draft transaction has committed.
      if (job.action && !await this.change(job, job)) return
      const result: VoiceResult = await request('/' + job.id + (job.action ? '/' + job.action : ''), job, controller.signal)
      if (!this.jobs.includes(job)) return
      if (job.action === 'cancel' || result.state === 'expired') {
        if (job.action === 'ack') {
          const next = { ...job, action: undefined }
          if (this.edited.has(job)) this.edited.add(next)
          await this.change(job, next)
        } else await this.change(job, undefined)
      } else if (result.state === 'ready') {
        await this.change(job, { id: job.id, subject: job.subject, draft: result.text, action: 'ack' })
      } else if (result.state !== 'waiting' || job.audio || job.action) {
        await this.change(job, { id: job.id, subject: job.subject, failed: result.state !== 'waiting' })
      }
    } catch { /* Busy or offline. Retry with the same ID and body. */ }
    finally {
      window.clearTimeout(timer)
      if (job.audio) this.uploading = false
      this.busy.delete(job.id)
      if (this.jobs.some(item => item.id === job.id && item !== job && (item.action === 'cancel' || (job.action !== 'ack' && item.action === 'ack')))) this.tick()
    }
  }
}
