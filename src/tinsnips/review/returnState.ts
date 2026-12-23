export interface PlaybackReturn {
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
  sessionStorage.setItem(KEY, JSON.stringify(state))
}

export function loadReturnState(): PlaybackReturn | null {
  const raw = sessionStorage.getItem(KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as PlaybackReturn
    if (!parsed || typeof parsed.cardId !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

export function clearReturnState(): void {
  sessionStorage.removeItem(KEY)
}
