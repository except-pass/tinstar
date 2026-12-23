import { useEffect, useRef } from 'react'
import { apiUrl } from '../apiClient'
import type { OverviewLocation } from '../cockpit/overviewQuery'

declare const __TINSTAR_BUILD_SHA__: string | null

const minute = 60_000
const storageKey = 'tinstar.eventer.lastReload'
const inputEvents = ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'keyup']
const shaPattern = /^[a-f0-9]{40}$/i

interface Environment {
  build: string | null
  now: () => number
  read: (url: string, init: RequestInit) => Promise<Response>
  storage: () => Pick<Storage, 'getItem' | 'setItem'>
  reload: () => void
}

const browser: Environment = {
  build: __TINSTAR_BUILD_SHA__,
  now: () => Date.now(),
  read: (url, init) => fetch(url, init),
  storage: () => window.sessionStorage,
  reload: () => window.location.reload(),
}

function mediaType(response: Response) {
  return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
}

async function pageReady(read: Environment['read'], init: RequestInit) {
  const page = await read(location.href, init)
  if (page.status !== 200 || mediaType(page) !== 'text/html') return false
  // Vite emits one external module entry. Parse it without running the new page.
  const template = document.createElement('template')
  template.innerHTML = await page.text()
  const src = template.content.querySelector('script[type="module"][src]')?.getAttribute('src')?.trim()
  if (!src || init.signal?.aborted) return false
  const url = new URL(src, location.href)
  if (url.origin !== location.origin) return false
  const script = await read(url.href, init)
  if (script.status !== 200 || !/^(text|application)\/javascript$/.test(mediaType(script) ?? '')) return false
  // A broken transfer can fail after the headers arrive.
  return (await script.arrayBuffer()).byteLength > 0
}

export function useEventerReload(page: OverviewLocation['page'], env = browser) {
  const lastInput = useRef(-Infinity)
  // Include the input that opened Eventer during in-app navigation.
  useEffect(() => {
    if (!env.build) return
    const onInput = () => { lastInput.current = env.now() }
    for (const event of inputEvents) document.addEventListener(event, onInput, { capture: true, passive: true })
    return () => {
      for (const event of inputEvents) document.removeEventListener(event, onInput, true)
    }
  }, [env])

  useEffect(() => {
    if (page !== 'eventer' || !env.build) return
    const idle = () => env.now() - lastInput.current >= 5 * minute

    let candidate: string | null = null
    let stopped = false
    let controller: AbortController
    let timer = window.setTimeout(poll, minute)

    async function poll() {
      controller = new AbortController()
      const { signal } = controller
      // A stalled connection must not stop checks for the rest of the day.
      timer = window.setTimeout(() => controller.abort(), minute)
      const init: RequestInit = { cache: 'no-store', redirect: 'error', signal }
      const previous = candidate
      candidate = null
      try {
        const response = await env.read(apiUrl('/api/deployment'), { ...init, credentials: 'include' })
        if (response.status !== 200) return
        const body = await response.json()
        const sha = body?.data?.sha
        if (signal.aborted || body?.ok !== true || typeof sha !== 'string' || !shaPattern.test(sha)) return
        const target = sha.toLowerCase()
        if (target === env.build) return
        candidate = target
        if (previous !== target || !idle()) return

        const storage = env.storage()
        const saved = storage.getItem(storageKey)
        if (saved !== null) {
          const last = JSON.parse(saved)
          if (typeof last?.sha !== 'string' || !shaPattern.test(last.sha) || !Number.isFinite(last.at)) return
          if (last.sha === target || env.now() - last.at < 10 * minute) return
        }
        if (!await pageReady(env.read, init)) {
          candidate = null
          return
        }
        if (signal.aborted || !idle()) return
        const record = JSON.stringify({ sha: target, at: env.now() })
        storage.setItem(storageKey, record)
        if (storage.getItem(storageKey) === record) env.reload()
      } catch {
        // A failed probe or inaccessible tab history cannot authorize a reload.
        candidate = null
      } finally {
        window.clearTimeout(timer)
        if (!stopped) timer = window.setTimeout(poll, minute)
      }
    }

    return () => {
      stopped = true
      window.clearTimeout(timer)
      controller?.abort()
    }
  }, [page, env])
}
