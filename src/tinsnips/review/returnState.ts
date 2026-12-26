/** Where the owner was reading in the open card. */
export interface ReadingPlace {
  scrollTop?: number
  /** For "more" and the parts in it, in their order: open or not. */
  parts?: boolean[]
}

export function readingPlace(): ReadingPlace {
  const body = document.querySelector('dialog.reading .body')
  return body ? { scrollTop: body.scrollTop, parts: [...body.querySelectorAll('details')].map(item => item.open) } : {}
}

export interface PlaybackReturn extends ReadingPlace {
  cardId: string
  chapterId: string | null
  recording?: string | null
  playback?: 'original' | 'clip'
  timeS: number
  playing: boolean
  selectedIds: string[]
  selectedVersions?: Record<string, string | null>
  sample?: boolean
  flowIds?: string[]
  revision: string
}

const KEY = 'tinsnips.review.return'

export function saveReturnState(state: PlaybackReturn): void {
  try { sessionStorage.setItem(KEY, JSON.stringify(state)) } catch {}
}

export function loadReturnState(): PlaybackReturn | null {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as PlaybackReturn
    if (!parsed || typeof parsed.cardId !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

export function clearReturnState(): void {
  try { sessionStorage.removeItem(KEY) } catch {}
}
