import React, { useCallback, useEffect, useRef, useState } from 'react'
import { TinSnipsPlayer } from './TinSnipsPlayer'
import { formatPlayerTime } from './formats/DemonstrationView'
import type {
  PlaybackAccessChecker,
  PlayerChapterItem,
  SourceJumpEvent,
  TinSnipsPlayerHandle,
} from './types'

export interface DailyReelBookmark {
  reel_id: string
  chapter_index: number
  time_s: number
  paused: boolean
  updated_at: string
}

export interface DailyReelPlayerProps {
  reelId: string
  title: string
  chapters: PlayerChapterItem[]
  totalDurationS: number
  coverageLabel: string
  accessChecker?: PlaybackAccessChecker
  initialBookmark?: DailyReelBookmark | null
  onSaveBookmark?: (bookmark: DailyReelBookmark) => void
  onSourceJump?: (event: SourceJumpEvent) => void
}

/**
 * Private daily highlights reel built from existing chapters.
 * Supports pause, resume from saved bookmark, and jumps to originals.
 * Sends no messages and executes no card transitions.
 */
export const DailyReelPlayer: React.FC<DailyReelPlayerProps> = ({
  reelId,
  title,
  chapters,
  totalDurationS,
  coverageLabel,
  accessChecker,
  initialBookmark = null,
  onSaveBookmark,
  onSourceJump,
}) => {
  const playerRef = useRef<TinSnipsPlayerHandle | null>(null)
  const [chapterIndex, setChapterIndex] = useState(
    Math.max(0, Math.min(chapters.length - 1, initialBookmark?.chapter_index ?? 0)),
  )
  const [timeS, setTimeS] = useState(initialBookmark?.time_s ?? 0)
  const [paused, setPaused] = useState(initialBookmark?.paused ?? true)

  const persistBookmark = useCallback(
    (nextIdx: number, nextTime: number, nextPaused: boolean) => {
      onSaveBookmark?.({
        reel_id: reelId,
        chapter_index: nextIdx,
        time_s: nextTime,
        paused: nextPaused,
        updated_at: new Date().toISOString(),
      })
    },
    [reelId, onSaveBookmark],
  )

  useEffect(() => {
    if (!initialBookmark) return
    setChapterIndex(Math.max(0, Math.min(chapters.length - 1, initialBookmark.chapter_index)))
    setTimeS(initialBookmark.time_s)
    setPaused(initialBookmark.paused)
  }, [initialBookmark?.reel_id, initialBookmark?.chapter_index, initialBookmark?.time_s, initialBookmark?.paused, chapters.length])

  const handlePauseReel = () => {
    playerRef.current?.pause()
    setPaused(true)
    persistBookmark(chapterIndex, playerRef.current?.getCurrentTime() ?? timeS, true)
  }

  const handleResumeReel = () => {
    playerRef.current?.seek(timeS)
    playerRef.current?.play()
    setPaused(false)
    persistBookmark(chapterIndex, timeS, false)
  }

  return (
    <section
      className="space-y-2.5 rounded-2xl border border-slate-700 bg-surface-panel p-3"
      aria-label="Private daily reel"
      data-testid="daily-reel-player"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-bold text-ink-high">{title}</div>
          <div className="text-[11px] text-ink-mid">
            Private daily reel · {chapters.length} chapters · {formatPlayerTime(totalDurationS)} total · {coverageLabel}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {paused ? (
            <button
              type="button"
              onClick={handleResumeReel}
              className="min-h-[36px] rounded-lg border border-primary/60 bg-primary/15 px-3 text-xs font-semibold text-primary"
              data-testid="daily-reel-resume-btn"
            >
              {timeS > 0 || chapterIndex > 0 ? 'Resume reel' : 'Play reel'}
            </button>
          ) : (
            <button
              type="button"
              onClick={handlePauseReel}
              className="min-h-[36px] rounded-lg border border-amber-400/50 bg-amber-400/15 px-3 text-xs font-semibold text-amber-200"
              data-testid="daily-reel-pause-btn"
            >
              Pause &amp; save
            </button>
          )}
        </div>
      </div>

      <div
        className="rounded-lg border border-slate-800 bg-surface-base px-2.5 py-1 text-[11px] text-ink-mid"
        data-testid="daily-reel-privacy-note"
      >
        Private review reel only — sends no notifications and changes no card.
      </div>

      <TinSnipsPlayer
        ref={playerRef}
        chapters={chapters}
        initialChapterIndex={chapterIndex}
        initialTimeS={timeS}
        initialPaused={paused}
        accessChecker={accessChecker}
        onChapterChange={(_ch, idx) => {
          setChapterIndex(idx)
          setTimeS(0)
          persistBookmark(idx, 0, paused)
        }}
        onTimeChange={(nextTime) => {
          setTimeS(nextTime)
          persistBookmark(chapterIndex, nextTime, paused)
        }}
        onPausedChange={(nextPaused) => {
          setPaused(nextPaused)
          persistBookmark(chapterIndex, timeS, nextPaused)
        }}
        onSourceJump={onSourceJump}
      />
    </section>
  )
}
