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
