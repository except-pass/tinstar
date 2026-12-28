import type { MouseEvent } from 'react'
import type { ContextLink } from './types'

export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url, 'https://review.invalid')
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

export function sameOriginMediaUrl(url: string | null): string | null {
  if (!url) return null
  if (url.startsWith('data:') || url.startsWith('blob:')) return null
  try {
    const parsed = new URL(url, window.location.origin)
    if (parsed.origin !== window.location.origin || parsed.pathname.startsWith('//') || !['http:', 'https:'].includes(parsed.protocol)) return null
    return parsed.pathname + parsed.search
  } catch {
    return null
  }
}

export function ContextAnchor({ link, onLeave }: { link: ContextLink; onLeave?: () => void }) {
  if (link.url && isSafeHttpUrl(link.url)) {
    return (
      <a rel="noopener noreferrer" target="_blank" href={link.url} onClick={onLeave}>
        {link.label}
      </a>
    )
  }
  return (
    <span>
      {link.label}
      {link.unavailableReason ? <small> · {link.unavailableReason}</small> : null}
    </span>
  )
}

export function sourceStateLabel(state: 'available' | 'missing' | 'stale' | 'closed'): string | null {
  if (state === 'missing') return 'This source is missing.'
  if (state === 'stale') return 'This source is stale.'
  if (state === 'closed') return 'This source is closed.'
  return null
}

/** Keep the destination intact and leave punctuation outside the link. */
export function LinkedText({ text, onLeave }: { text: string; onLeave?: () => void }) {
  const prose = text.replace(/\bPR\s+(?=https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+\b)/gi, '')
  return prose.split(/(https?:\/\/[^\s<>"']+)/gi).map((part, index) => {
    if (index % 2 === 0) return part
    const url = part.replace(/[.,!?;:)\]}]+$/, '')
    if (!isSafeHttpUrl(url)) return part
    const parsed = new URL(url)
    const pull = parsed.pathname.match(/^\/[^/]+\/[^/]+\/pull\/(\d+)(?:\/|$)/)
    return <span key={index}>
      <a href={url} onClick={onLeave} target="_blank" rel="noopener noreferrer">
        {pull ? `Pull request ${pull[1]}` : parsed.hostname}
      </a>{part.slice(url.length)}
    </span>
  })
}

// Keep the feedback queue alive even when the browser cannot persist recordings.
export function navigateReview(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  history.pushState(null, '', event.currentTarget.href)
  window.dispatchEvent(new PopStateEvent('popstate'))
}
