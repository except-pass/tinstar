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
  const tail = parts.pop() ?? ''
  const rest = tail.replace(/^(?::[^\n]*\n|\n)+/, '')
  if (rest.length > 4 * 1024 * 1024) throw new Error('Incomplete SSE frame exceeds limit')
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

  if (tail.slice(0, tail.length - rest.length).includes(':')) {
    frames.push({ event: 'heartbeat', id: null, data: '', isCommentOnly: true })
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
  private run: AbortController | null = null
  private abortController: AbortController | null = null
  private staleTimer: ReturnType<typeof setInterval> | null = null
  private reconnectAttempt = 0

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
    if (this.run) return
    this.run = new AbortController()
    const { signal } = this.run
    this.staleTimer = setInterval(() => {
      if (signal.aborted) return
      const next = checkStaleness(this.state, Date.now())
      if (next !== this.state) {
        this.setState(next)
        this.abortController?.abort()
      }
    }, STALE_CHECK_INTERVAL_MS)
    void this.loop(signal)
  }

  stop(): void {
    this.run?.abort()
    this.run = null
    if (this.staleTimer) {
      clearInterval(this.staleTimer)
      this.staleTimer = null
    }
    this.abortController?.abort()
    this.abortController = null
  }

  retryNow(): void {
    if (!this.run) return
    this.stop()
    this.reconnectAttempt = 0
    this.start()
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

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      signal.addEventListener('abort', finish, { once: true })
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
      if (controller.signal.aborted) return 'offline'
      if (res.status === 404 || res.status === 501) {
        this.setState(markUnavailable(this.state, 'Event feed not available'))
        return 'unavailable'
      }
      if (!res.ok) {
        this.setState(markOffline(this.state, `Event feed error (HTTP ${res.status}); reconnecting.`))
        return 'offline'
      }
      const env = parseEnvelope(await res.text())
      if (controller.signal.aborted) return 'offline'
      if (!env.ok) {
        this.setState(markOffline(this.state, `${env.reason}; retrying.`))
        return 'offline'
      }
      const applied = applySnapshot(this.state, env.data, Date.now())
      this.setState(applied.state)
      if (!applied.ok) return 'offline'
      return 'connected'
    } catch {
      if (!controller.signal.aborted) {
        this.setState(markOffline(this.state, 'Event feed unreachable; reconnecting automatically.'))
      }
      return 'offline'
    } finally {
      if (this.abortController === controller) this.abortController = null
    }
  }

  private async catchUpHistory(signal: AbortSignal): Promise<'stream' | 'snapshot' | 'unavailable' | 'offline'> {
    for (let page = 0; page < MAX_CATCHUP_PAGES; page++) {
      if (signal.aborted) return 'offline'
      const cursor = this.state.cursor
      if (!cursor) return 'snapshot'
      const controller = new AbortController()
      this.abortController = controller
      try {
        const res = await apiFetch(
          `/api/reconciliation/eventer/history?after=${encodeURIComponent(cursor)}&limit=${HISTORY_PAGE_LIMIT}`,
          { method: 'GET', signal: controller.signal },
        )
        if (controller.signal.aborted) return 'offline'
        if (res.status === 404 || res.status === 501) {
          this.setState(markUnavailable(this.state, 'Event feed not available'))
          return 'unavailable'
        }
        if (!res.ok) {
          this.setState(markOffline(this.state, `History catch-up failed (HTTP ${res.status}); reconnecting.`))
          return 'offline'
        }
        const env = parseEnvelope(await res.text())
        if (controller.signal.aborted) return 'offline'
        if (!env.ok) {
          this.setState(markOffline(this.state, `${env.reason}; retrying.`))
          return 'offline'
        }
        const resApply = applyHistoryResume(this.state, env.data, Date.now())
        this.setState(resApply.state)
        if (resApply.action === 'rebuild_snapshot') return 'snapshot'
        if (resApply.action === 'connect_stream') return 'stream'
        if (resApply.action === 'retry_later' || resApply.action === 'warn') return 'offline'
        // action === 'fetch_more' continues the loop with the updated cursor
      } catch {
        if (!controller.signal.aborted) {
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
        if (controller.signal.aborted) return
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
      if (controller.signal.aborted) return 'offline'
      if (res.status === 404 || res.status === 501) {
        this.setState(markUnavailable(this.state, 'Event feed not available'))
        return 'unavailable'
      }
      if (!res.ok || !res.body) {
        this.setState(markOffline(this.state, `Event stream disconnected (HTTP ${res.status}); reconnecting.`))
        return 'offline'
      }

      const openedAt = Date.now()
      const reader = res.body.getReader()
      const onAbort = () => {
        void reader.cancel().catch(() => {})
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      const decoder = new TextDecoder()
      let buffer = ''

      try {
        while (true) {
          const { value, done } = await reader.read()
          if (controller.signal.aborted) return 'offline'
          if (done) {
            this.setState(markOffline(this.state))
            return 'offline'
          }
          scheduleIdle()
          const chunk = decoder.decode(value, { stream: true })
          if (!chunk) continue
          buffer += chunk
          const parsed = parseSseBuffer(buffer)
          buffer = parsed.rest
          const nowMs = Date.now()

          if (nowMs - openedAt >= BASE_RECONNECT_MS && parsed.frames.length) this.reconnectAttempt = 0

          for (const frame of parsed.frames) {
            if (controller.signal.aborted) return 'offline'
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
                this.setState(applyHistoryResume(this.state, null, nowMs).state)
                return 'offline'
              }
              const resResume = applyHistoryResume(this.state, payload, nowMs)
              this.setState(resResume.state)
              if (resResume.action === 'rebuild_snapshot') return 'snapshot'
              if (resResume.action === 'connect_stream') continue
              return resResume.action === 'fetch_more' ? 'history' : 'offline'
            }
          }
        }
      } finally {
        controller.signal.removeEventListener('abort', onAbort)
        if (!controller.signal.aborted) onAbort()
      }
    } catch {
      if (!controller.signal.aborted && this.state.status !== 'stale') {
        this.setState(markOffline(this.state, 'Event stream interrupted; reconnecting automatically.'))
      }
      return 'offline'
    } finally {
      if (idleTimer) clearTimeout(idleTimer)
      if (this.abortController === controller) this.abortController = null
    }
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let nextPhase: 'snapshot' | 'history' | 'stream' = this.state.hasSnapshot && this.state.cursor ? 'history' : 'snapshot'

    while (!signal.aborted) {
      if (nextPhase === 'snapshot') {
        const res = await this.fetchSnapshot()
        if (signal.aborted) break
        if (res === 'connected') {
          nextPhase = 'stream'
          continue
        }
        await this.wait(this.backoffDelay(res === 'unavailable'), signal)
        nextPhase = 'snapshot'
        continue
      }

      if (nextPhase === 'history') {
        const res = await this.catchUpHistory(signal)
        if (signal.aborted) break
        if (res === 'stream') {
          nextPhase = 'stream'
          continue
        }
        if (res === 'snapshot') {
          nextPhase = 'snapshot'
          continue
        }
        await this.wait(this.backoffDelay(res === 'unavailable'), signal)
        nextPhase = res === 'unavailable' ? 'snapshot' : 'history'
        continue
      }

      const streamResult = await this.openStream()
      if (signal.aborted) break
      if (streamResult === 'snapshot') {
        nextPhase = 'snapshot'
        continue
      }
      if (streamResult === 'unavailable') {
        await this.wait(this.backoffDelay(true), signal)
        nextPhase = 'snapshot'
        continue
      }
      if (streamResult === 'history') {
        nextPhase = 'history'
        continue
      }
      await this.wait(this.backoffDelay(false), signal)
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

  return { state, retryNow, setFollowing, select, showMoreLocal }
}
