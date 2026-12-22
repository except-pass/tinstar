import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '../apiClient'
import {
  applyDelta,
  applyHistoryResume,
  applySnapshot,
  checkStaleness,
  createInitialMonitorState,
  LOG_PAGE_SIZE,
  markConnecting,
  markOffline,
  markUnavailable,
  recordHeartbeat,
  selectMonitorItem,
  setFollowingLatest,
  showOlderLogEntries,
  STALE_FEED_TIMEOUT_MS,
  type EventerMonitorState,
  type MonitorSelection,
} from './store'

const HISTORY_PAGE_LIMIT = 500
const MAX_CATCHUP_PAGES = 20
const UNAVAILABLE_RETRY_MS = 30_000
const BASE_RECONNECT_MS = 2_000
const MAX_RECONNECT_MS = 30_000
const STALE_CHECK_INTERVAL_MS = 5_000

export interface SseFrame {
  event: string
  id: string | null
  data: string
  isCommentOnly: boolean
}

/** Parses complete SSE frames from a text buffer, returning parsed frames and the remaining incomplete tail. */
export function parseSseBuffer(buffer: string): { frames: SseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const parts = normalized.split('\n\n')
  const rest = parts.pop() ?? ''
  const frames: SseFrame[] = []

  for (const block of parts) {
    if (!block) continue
    let event = 'message'
    let id: string | null = null
    const dataLines: string[] = []
    let hasField = false

    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue
      hasField = true
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') event = value || 'message'
      else if (field === 'data') dataLines.push(value)
      else if (field === 'id') id = value
    }

    if (!hasField) {
      frames.push({ event: 'heartbeat', id: null, data: '', isCommentOnly: true })
    } else {
      frames.push({ event, id, data: dataLines.join('\n'), isCommentOnly: false })
    }
  }

  return { frames, rest }
}

interface ApiEnvelope {
  ok?: boolean
  data?: unknown
  error?: { message?: string }
}

function parseEnvelope(rawText: string): { ok: true; data: unknown } | { ok: false; reason: string } {
  if (!rawText) return { ok: false, reason: 'Empty response from feed' }
  try {
    const body = JSON.parse(rawText) as ApiEnvelope
    if (body && body.ok && body.data !== undefined) return { ok: true, data: body.data }
    return { ok: false, reason: body?.error?.message ?? 'Feed envelope missing data' }
  } catch {
    return { ok: false, reason: 'Malformed JSON from feed' }
  }
}

export class EventerFeedController {
  private state: EventerMonitorState
  private readonly listeners = new Set<(state: EventerMonitorState) => void>()
  private stopped = false
  private abortController: AbortController | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private staleTimer: ReturnType<typeof setInterval> | null = null
  private reconnectAttempt = 0
  private loadingEarlier = false
  private running = false

  constructor(initialState: EventerMonitorState = createInitialMonitorState()) {
    this.state = initialState
  }

  getState(): EventerMonitorState {
    return this.state
  }

  subscribe(listener: (state: EventerMonitorState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private setState(next: EventerMonitorState): void {
    if (next === this.state) return
    this.state = next
    for (const listener of this.listeners) listener(this.state)
  }

  start(): void {
    if (this.running) return
    this.stopped = false
    this.running = true
    this.staleTimer = setInterval(() => {
      if (this.stopped) return
      const next = checkStaleness(this.state, Date.now())
      if (next !== this.state) {
        this.setState(next)
        this.abortController?.abort()
      }
    }, STALE_CHECK_INTERVAL_MS)
    void this.loop()
  }

  stop(): void {
    this.stopped = true
    this.running = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.staleTimer) {
      clearInterval(this.staleTimer)
      this.staleTimer = null
    }
    this.abortController?.abort()
    this.abortController = null
  }

  retryNow(): void {
    if (this.stopped) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempt = 0
    this.abortController?.abort()
    if (!this.running) this.start()
  }

  setFollowing(following: boolean): void {
    this.setState(setFollowingLatest(this.state, following))
  }

  select(selection: MonitorSelection): void {
    this.setState(selectMonitorItem(this.state, selection))
  }

  showMoreLocal(): void {
    this.setState(showOlderLogEntries(this.state, LOG_PAGE_SIZE))
  }

  async loadEarlierHistory(): Promise<void> {
    if (this.loadingEarlier || this.stopped) return
    const oldest = this.state.history[0]?.cursor
    if (!oldest) return
    this.loadingEarlier = true
    try {
      const res = await apiFetch(
        `/api/reconciliation/eventer/history?before=${encodeURIComponent(oldest)}&limit=${LOG_PAGE_SIZE}`,
        { method: 'GET' },
      )
      if (!res.ok) return
      const env = parseEnvelope(await res.text())
      if (!env.ok) return
      const result = applyHistoryResume(this.state, env.data, 'before', Date.now())
      this.setState(showOlderLogEntries(result.state, LOG_PAGE_SIZE))
    } catch {
      // Keep current retained history visible if paging older entries fails.
    } finally {
      this.loadingEarlier = false
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise(resolve => {
      if (this.stopped) {
        resolve()
        return
      }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        resolve()
      }, ms)
    })
  }

  private backoffDelay(unavailable = false): number {
    if (unavailable) return UNAVAILABLE_RETRY_MS
    const exp = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** Math.min(this.reconnectAttempt, 4))
    this.reconnectAttempt++
    return exp
  }

  private async fetchSnapshot(): Promise<'connected' | 'unavailable' | 'offline'> {
    if (!this.state.hasSnapshot) {
      this.setState(markConnecting(this.state))
    }
    const controller = new AbortController()
    this.abortController = controller
    try {
      const res = await apiFetch('/api/reconciliation/eventer/snapshot', {
        method: 'GET',
        signal: controller.signal,
      })
      if (res.status === 404 || res.status === 501) {
        this.setState(markUnavailable(this.state, 'Event feed not available'))
        return 'unavailable'
      }
      if (!res.ok) {
        this.setState(markOffline(this.state, `Event feed error (HTTP ${res.status}); reconnecting.`))
        return 'offline'
      }
      const env = parseEnvelope(await res.text())
      if (!env.ok) {
        this.setState(markOffline(this.state, `${env.reason}; retrying.`))
        return 'offline'
      }
      const applied = applySnapshot(this.state, env.data, Date.now())
      this.setState(applied.state)
      if (!applied.ok) return 'offline'
      this.reconnectAttempt = 0
      return 'connected'
    } catch {
      if (!this.stopped) {
        this.setState(markOffline(this.state, 'Event feed unreachable; reconnecting automatically.'))
      }
      return 'offline'
    } finally {
      if (this.abortController === controller) this.abortController = null
    }
  }

  private async catchUpHistory(): Promise<'stream' | 'snapshot' | 'unavailable' | 'offline'> {
    for (let page = 0; page < MAX_CATCHUP_PAGES; page++) {
      if (this.stopped) return 'offline'
      const cursor = this.state.cursor
      if (!cursor) return 'snapshot'
      const controller = new AbortController()
      this.abortController = controller
      try {
        const res = await apiFetch(
          `/api/reconciliation/eventer/history?after=${encodeURIComponent(cursor)}&limit=${HISTORY_PAGE_LIMIT}`,
          { method: 'GET', signal: controller.signal },
        )
        if (res.status === 404 || res.status === 501) {
          this.setState(markUnavailable(this.state, 'Event feed not available'))
          return 'unavailable'
        }
        if (!res.ok) {
          this.setState(markOffline(this.state, `History catch-up failed (HTTP ${res.status}); reconnecting.`))
          return 'offline'
        }
        const env = parseEnvelope(await res.text())
        if (!env.ok) {
          this.setState(markOffline(this.state, `${env.reason}; retrying.`))
          return 'offline'
        }
        const resApply = applyHistoryResume(this.state, env.data, 'after', Date.now())
        this.setState(resApply.state)
        if (resApply.action === 'rebuild_snapshot') return 'snapshot'
        if (resApply.action === 'connect_stream') {
          this.reconnectAttempt = 0
          return 'stream'
        }
        if (resApply.action === 'retry_later' || resApply.action === 'warn') return 'offline'
        // action === 'fetch_more' continues the loop with the updated cursor
      } catch {
        if (!this.stopped) {
          this.setState(markOffline(this.state, 'Feed connection lost during catch-up; reconnecting.'))
        }
        return 'offline'
      } finally {
        if (this.abortController === controller) this.abortController = null
      }
    }
    return 'snapshot'
  }

  private async openStream(): Promise<'history' | 'snapshot' | 'unavailable' | 'offline'> {
    const cursor = this.state.cursor
    if (!cursor) return 'snapshot'
    const controller = new AbortController()
    this.abortController = controller
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        this.setState(checkStaleness(this.state, Date.now() + STALE_FEED_TIMEOUT_MS))
        controller.abort()
      }, STALE_FEED_TIMEOUT_MS)
    }
    scheduleIdle()

    try {
      const res = await apiFetch(
        `/api/reconciliation/eventer/stream?after=${encodeURIComponent(cursor)}`,
        {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'Last-Event-ID': cursor,
          },
          signal: controller.signal,
        },
      )
      if (res.status === 404 || res.status === 501) {
        this.setState(markUnavailable(this.state, 'Event feed not available'))
        return 'unavailable'
      }
      if (!res.ok || !res.body) {
        this.setState(markOffline(this.state, `Event stream disconnected (HTTP ${res.status}); reconnecting.`))
        return 'offline'
      }

      this.reconnectAttempt = 0
      this.setState(recordHeartbeat(this.state, Date.now()))

      const reader = res.body.getReader()
      const onAbort = () => {
        void reader.cancel().catch(() => {})
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      const decoder = new TextDecoder()
      let buffer = ''

      try {
        while (!this.stopped) {
          const { value, done } = await reader.read()
          if (done) break
          scheduleIdle()
          const chunk = decoder.decode(value, { stream: true })
          if (!chunk) continue
          buffer += chunk
          const parsed = parseSseBuffer(buffer)
          buffer = parsed.rest
          const nowMs = Date.now()

          if (parsed.frames.length === 0 && chunk.includes(':')) {
            this.setState(recordHeartbeat(this.state, nowMs))
          }

          for (const frame of parsed.frames) {
            if (frame.isCommentOnly || frame.event === 'heartbeat') {
              this.setState(recordHeartbeat(this.state, nowMs))
              continue
            }
            if (frame.event === 'delta') {
              let payload: unknown
              try { payload = JSON.parse(frame.data) } catch {
                this.setState(applyDelta(this.state, null, nowMs).state)
                continue
              }
              const resDelta = applyDelta(this.state, payload, nowMs)
              this.setState(resDelta.state)
              if (resDelta.action === 'need_history') return 'history'
              continue
            }
            if (frame.event === 'resume') {
              let payload: unknown
              try { payload = JSON.parse(frame.data) } catch {
                this.setState(applyHistoryResume(this.state, null, 'after', nowMs).state)
                return 'history'
              }
              const resResume = applyHistoryResume(this.state, payload, 'after', nowMs)
              this.setState(resResume.state)
              if (resResume.action === 'rebuild_snapshot') return 'snapshot'
              if (resResume.action === 'fetch_more') return 'history'
              return 'history'
            }
          }
        }
      } finally {
        controller.signal.removeEventListener('abort', onAbort)
      }

      return this.state.cursor ? 'history' : 'snapshot'
    } catch {
      if (!this.stopped && this.state.status !== 'stale') {
        this.setState(markOffline(this.state, 'Event stream interrupted; reconnecting automatically.'))
      }
      return this.state.cursor ? 'history' : 'snapshot'
    } finally {
      if (idleTimer) clearTimeout(idleTimer)
      if (this.abortController === controller) this.abortController = null
    }
  }

  private async loop(): Promise<void> {
    let nextPhase: 'snapshot' | 'history' | 'stream' = this.state.hasSnapshot && this.state.cursor ? 'history' : 'snapshot'

    while (!this.stopped) {
      if (nextPhase === 'snapshot') {
        const res = await this.fetchSnapshot()
        if (this.stopped) break
        if (res === 'connected') {
          nextPhase = 'stream'
          continue
        }
        await this.wait(this.backoffDelay(res === 'unavailable'))
        nextPhase = 'snapshot'
        continue
      }

      if (nextPhase === 'history') {
        const res = await this.catchUpHistory()
        if (this.stopped) break
        if (res === 'stream') {
          nextPhase = 'stream'
          continue
        }
        if (res === 'snapshot') {
          nextPhase = 'snapshot'
          continue
        }
        await this.wait(this.backoffDelay(res === 'unavailable'))
        nextPhase = res === 'unavailable' ? 'snapshot' : 'history'
        continue
      }

      const streamResult = await this.openStream()
      if (this.stopped) break
      if (streamResult === 'snapshot') {
        nextPhase = 'snapshot'
        continue
      }
      if (streamResult === 'unavailable') {
        await this.wait(this.backoffDelay(true))
        nextPhase = 'snapshot'
        continue
      }
      if (streamResult === 'history') {
        if (this.state.status !== 'live') {
          await this.wait(this.backoffDelay(false))
        }
        nextPhase = 'history'
        continue
      }
      await this.wait(this.backoffDelay(false))
      nextPhase = this.state.cursor ? 'history' : 'snapshot'
    }
  }
}

export interface EventerFeedHook {
  state: EventerMonitorState
  retryNow: () => void
  setFollowing: (following: boolean) => void
  select: (selection: MonitorSelection) => void
  showMoreLocal: () => void
  loadEarlierHistory: () => Promise<void>
}

export function useEventerFeed(initialState?: EventerMonitorState, enabled = true): EventerFeedHook {
  const controllerRef = useRef<EventerFeedController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = new EventerFeedController(initialState)
  }
  const [state, setState] = useState<EventerMonitorState>(() => controllerRef.current!.getState())

  useEffect(() => {
    const controller = controllerRef.current!
    const unsub = controller.subscribe(setState)
    if (enabled) controller.start()
    return () => {
      unsub()
      controller.stop()
    }
  }, [enabled])

  const retryNow = useCallback(() => controllerRef.current?.retryNow(), [])
  const setFollowing = useCallback((following: boolean) => controllerRef.current?.setFollowing(following), [])
  const select = useCallback((selection: MonitorSelection) => controllerRef.current?.select(selection), [])
  const showMoreLocal = useCallback(() => controllerRef.current?.showMoreLocal(), [])
  const loadEarlierHistory = useCallback(() => controllerRef.current?.loadEarlierHistory() ?? Promise.resolve(), [])

  return { state, retryNow, setFollowing, select, showMoreLocal, loadEarlierHistory }
}
