import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FormatBlockView } from './FormatBlockView'
import {
  getActiveNarrationCue,
  isTimeInSilentStretch,
  type ChapterPresentation,
  type PresentationFormat,
} from './presentation'
import type { TinSnip, TinSnipChapter } from './types'

interface ClipPlayerProps {
  snip: TinSnip
  cardKey: string
  initialPositionS: number
  paused: boolean
  captionsOn?: boolean
  activeChapterId?: string | null
  restoreNonce?: number
  chapterPresentation?: ChapterPresentation | null
  onPausedChange: (paused: boolean) => void
  onCaptionsChange?: (captionsOn: boolean) => void
  onActiveChapterChange?: (chapterId: string) => void
  onPositionChange: (posS: number) => void
  onOpenEvidence: (criterionId: string | null, chapterId: string | null) => void
  onSelectChapterCard?: (cardKey: string) => void
}

const FORMAT_LABELS: Record<PresentationFormat, string> = {
  demonstration: 'Demo',
  before_after: 'Before / After',
  reference_actual: 'Ref / Actual',
  measurement: 'Metrics',
  sequence: 'Sequence',
  evidence_summary: 'Summary',
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${r.toString().padStart(2, '0')}`
}

export const ClipPlayer: React.FC<ClipPlayerProps> = ({
  snip,
  cardKey,
  initialPositionS,
  paused,
  captionsOn: controlledCaptionsOn,
  activeChapterId = null,
  restoreNonce = 0,
  chapterPresentation = null,
  onPausedChange,
  onCaptionsChange,
  onActiveChapterChange,
  onPositionChange,
  onOpenEvidence,
  onSelectChapterCard,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [currentTime, setCurrentTime] = useState<number>(initialPositionS)
  const [localCaptionsOn, setLocalCaptionsOn] = useState(true)
  const captionsOn = controlledCaptionsOn ?? localCaptionsOn
  const setCaptionsOn = (next: boolean | ((v: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(captionsOn) : next
    setLocalCaptionsOn(resolved)
    onCaptionsChange?.(resolved)
  }
  const [zoomOpen, setZoomOpen] = useState(false)
  const [zoomScale, setZoomScale] = useState<1 | 1.5 | 2>(1.5)
  const [videoFailed, setVideoFailed] = useState(false)
  const [muted, setMuted] = useState(true)
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null)
  const [sequenceZoomUrl, setSequenceZoomUrl] = useState<string | null>(null)

  const blocks = chapterPresentation?.blocks ?? []
  const activeBlock = useMemo(
    () => blocks.find((b) => b.block_id === selectedBlockId) ?? blocks[0] ?? null,
    [blocks, selectedBlockId],
  )

  useEffect(() => {
    setSelectedBlockId(null)
    setSequenceZoomUrl(null)
    setMuted(true)
  }, [cardKey, chapterPresentation?.chapter_id])

  const hasPlayableVideo = useMemo(() => {
    if (!activeBlock) return true
    if (activeBlock.format === 'demonstration') return true
    if (activeBlock.format === 'before_after') {
      return activeBlock.before.media_kind === 'video' || activeBlock.after.media_kind === 'video'
    }
    return false
  }, [activeBlock])

  const hasMediaSteps =
    activeBlock?.format === 'sequence' && activeBlock.steps.some((s) => Boolean(s.media_url))

  const isGrowingCardFormat =
    activeBlock?.format === 'evidence_summary' ||
    activeBlock?.format === 'measurement' ||
    activeBlock?.format === 'reference_actual' ||
    (activeBlock?.format === 'sequence' && !hasMediaSteps)

  const zoomImageUrl = useMemo(() => {
    if (activeBlock?.format === 'before_after') {
      return activeBlock.after.poster_url ?? activeBlock.after.media_url
    }
    if (activeBlock?.format === 'reference_actual') {
      return activeBlock.actual.poster_url ?? activeBlock.actual.media_url
    }
    if (activeBlock?.format === 'sequence' && sequenceZoomUrl) {
      return sequenceZoomUrl
    }
    return snip.poster_url
  }, [activeBlock, sequenceZoomUrl, snip.poster_url])

  const hasZoomTarget =
    activeBlock?.format !== 'evidence_summary' &&
    activeBlock?.format !== 'measurement' &&
    !(activeBlock?.format === 'sequence' && !hasMediaSteps) &&
    Boolean(zoomImageUrl)

  const cardChapter = useMemo(
    () =>
      (activeChapterId
        ? snip.chapters.find((c) => c.chapter_id === activeChapterId)
        : undefined) ??
      snip.chapters.find((c) => c.card_key === cardKey) ??
      snip.chapters[0] ??
      null,
    [snip.chapters, cardKey, activeChapterId],
  )

  // Determine start time on mount, card/chapter change, or return from Details/Evidence.
  const initialPosRef = useRef(initialPositionS)
  initialPosRef.current = initialPositionS

  useEffect(() => {
    const startAt =
      initialPosRef.current > 0.05 ? initialPosRef.current : (cardChapter?.start_s ?? 0)
    setVideoFailed(false)
    setCurrentTime(startAt)
    const vid = videoRef.current
    if (!vid) return
    const applyStart = () => {
      try {
        vid.currentTime = Math.min(startAt, Math.max(0, (vid.duration || snip.duration_s) - 0.1))
      } catch {
        // Ignore seek errors before metadata is ready
      }
    }
    if (vid.readyState >= 1) {
      applyStart()
    } else {
      vid.addEventListener('loadedmetadata', applyStart, { once: true })
    }
  }, [snip.snip_id, cardKey, activeChapterId, restoreNonce, snip.duration_s, cardChapter?.start_s])

  useEffect(() => {
    const vid = videoRef.current
    if (!vid || videoFailed) return
    if (paused) {
      if (typeof vid.pause === 'function') vid.pause()
    } else if (typeof vid.play === 'function') {
      const playPromise = vid.play() as Promise<void> | undefined
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          // Some browsers reject autoplay without gesture; user can tap Play.
        })
      }
    }
  }, [paused, snip.snip_id, videoFailed])

  // Fallback timer when video fails or in jsdom unit tests
  useEffect(() => {
    if (!videoFailed || paused) return
    const id = window.setInterval(() => {
      setCurrentTime((prev) => {
        const next = prev + 0.25 >= snip.duration_s ? 0 : prev + 0.25
        onPositionChange(next)
        return next
      })
    }, 250)
    return () => window.clearInterval(id)
  }, [videoFailed, paused, snip.duration_s, onPositionChange])

  const activeCaption = useMemo(() => {
    const sourceCaptions =
      activeBlock && activeBlock.timed_captions.length > 0
        ? activeBlock.timed_captions
        : snip.captions
    return sourceCaptions.find((c) => currentTime >= c.start_s && currentTime < c.end_s) ?? null
  }, [activeBlock, snip.captions, currentTime])

  const silentStretch = useMemo(
    () => (activeBlock ? isTimeInSilentStretch(activeBlock.silent_stretches, currentTime) : null),
    [activeBlock, currentTime],
  )

  const activeNarration = useMemo(
    () => (activeBlock ? getActiveNarrationCue(activeBlock, currentTime) : null),
    [activeBlock, currentTime],
  )

  const handleTimeUpdate = () => {
    const vid = videoRef.current
    if (!vid) return
    setCurrentTime(vid.currentTime)
    onPositionChange(vid.currentTime)
  }

  const handleSeek = (targetS: number) => {
    const clamped = Math.max(0, Math.min(snip.duration_s, targetS))
    setCurrentTime(clamped)
    onPositionChange(clamped)
    if (videoRef.current) {
      try {
        videoRef.current.currentTime = clamped
      } catch {
        // Ignore
      }
    }
  }

  const handleReplay = () => {
    const restartAt = cardChapter?.start_s ?? 0
    handleSeek(restartAt)
    onPausedChange(false)
  }

  const handleChapterTap = (ch: TinSnipChapter) => {
    handleSeek(ch.start_s)
    onActiveChapterChange?.(ch.chapter_id)
    if (ch.card_key !== cardKey && onSelectChapterCard) {
      onSelectChapterCard(ch.card_key)
    }
  }

  const progressPct = snip.duration_s > 0 ? Math.min(100, (currentTime / snip.duration_s) * 100) : 0

  return (
    <div className="flex flex-col gap-1.5" data-testid="clip-player">
      {/* Off-Picture Media Header Bar — only show timer & captions toggle when clip plays */}
      {hasPlayableVideo && (
        <div className="flex items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-1.5">
            <span className="tinsnips-mono rounded bg-surface-raised px-2 py-0.5 text-[11px] font-medium text-ink-high border border-slate-800">
              {formatTime(currentTime)} / {formatTime(snip.duration_s)}
            </span>
            {paused && (
              <span
                className="rounded bg-amber-500/90 px-2 py-0.5 text-[10px] font-bold uppercase text-black"
                data-testid="clip-paused-badge"
              >
                Paused
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setCaptionsOn((v) => !v)}
            aria-pressed={captionsOn}
            className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high active:bg-surface-hover"
            data-testid="toggle-captions-btn"
          >
            {captionsOn ? 'CC On' : 'CC Off'}
          </button>
        </div>
      )}

      {/* Format Switcher Pills when a chapter holds multiple presentation formats */}
      {blocks.length > 1 && (
        <div
          className="tinsnips-no-scrollbar flex items-center gap-1.5 overflow-x-auto"
          role="tablist"
          aria-label="Chapter presentation formats"
          data-testid="format-switcher"
        >
          {blocks.map((blk) => {
            const isSel = activeBlock?.block_id === blk.block_id
            return (
              <button
                key={blk.block_id}
                type="button"
                role="tab"
                aria-selected={isSel}
                onClick={() => setSelectedBlockId(blk.block_id)}
                className={`min-h-[44px] shrink-0 rounded-lg border px-2.5 text-[11px] font-semibold ${
                  isSel
                    ? 'border-[#61e3db] bg-[#143437] text-[#61e3db]'
                    : 'border-slate-700 bg-surface-raised text-ink-mid'
                }`}
                data-testid={`format-tab-${blk.format}`}
              >
                {blk.tab_label ?? FORMAT_LABELS[blk.format]}
              </button>
            )
          })}
        </div>
      )}

      {/* Main Media Frame — grows cleanly for summaries/metrics, fixed frame for clips/comparisons */}
      <div
        className={`relative mx-auto w-full rounded-xl border border-slate-700/70 bg-surface-base ${
          isGrowingCardFormat
            ? 'min-h-[120px]'
            : 'overflow-hidden h-[clamp(156px,33dvh,320px)]'
        }`}
      >
        {activeBlock && !videoFailed ? (
          <FormatBlockView
            block={activeBlock}
            paused={paused}
            currentTime={currentTime}
            posterUrl={snip.poster_url}
            videoRef={videoRef}
            muted={muted}
            onToggleMuted={() => setMuted((m) => !m)}
            onActiveStepMediaChange={setSequenceZoomUrl}
            onSeek={handleSeek}
            onTimeUpdate={(t) => {
              setCurrentTime(t)
              onPositionChange(t)
            }}
            onVideoError={() => setVideoFailed(true)}
          />
        ) : !videoFailed ? (
          <video
            ref={videoRef}
            key={snip.snip_id}
            src={snip.media_url}
            poster={snip.poster_url}
            muted
            playsInline
            autoPlay={!paused}
            loop
            preload="auto"
            onTimeUpdate={handleTimeUpdate}
            onError={() => setVideoFailed(true)}
            className="h-full w-full object-contain bg-surface-base"
            data-testid="clip-video"
          />
        ) : (
          <div className="relative flex h-full w-full flex-col items-center justify-center bg-surface-panel p-4 text-center">
            <img
              src={snip.poster_url}
              alt={`${cardKey} evidence preview`}
              className="max-h-full max-w-full rounded-lg object-contain opacity-90"
            />
            <span className="mt-2 rounded bg-surface-raised px-2 py-1 text-[11px] text-ink-mid">
              Animated card preview ({formatTime(currentTime)} / {formatTime(snip.duration_s)})
            </span>
          </div>
        )}
      </div>

      {/* Silent-Narration Indicator / Narration Cue / Live Captions */}
      {silentStretch && (
        <div
          className="rounded-lg border border-amber-400/40 bg-[#211f1b] px-2.5 py-1 text-center text-[11px] font-semibold text-[#ffcd85]"
          data-testid="silent-narration-badge"
        >
          Narration silent — judging original audio ({silentStretch.reason})
        </div>
      )}
      {!silentStretch && activeNarration && (
        <div
          className="rounded-lg border border-[#234048] bg-[#10272c] px-2.5 py-1 text-center text-[11px] text-[#edf9f9]"
          data-testid="narration-cue-strip"
        >
          {activeNarration.text}
        </div>
      )}
      {hasPlayableVideo && captionsOn && (
        <div
          className="min-h-[36px] flex items-center justify-center rounded-lg border border-slate-800 bg-surface-base px-2.5 py-1 text-center text-xs leading-snug text-ink-high"
          data-testid="clip-caption"
        >
          {activeCaption ? activeCaption.text : ' '}
        </div>
      )}

      {/* Chapter Progress Bar — show when multi-card chapters or playable video */}
      {(snip.chapters.length > 1 || hasPlayableVideo) && (
        <div className="flex flex-col gap-1" data-testid="chapter-progress">
          <div className="flex w-full items-stretch gap-1">
            {(() => {
              const allSameCard =
                snip.chapters.length > 1 && snip.chapters.every((c) => c.card_key === cardKey)
              return snip.chapters.map((ch) => {
                const span = Math.max(0.5, ch.end_s - ch.start_s)
                const widthPct = (span / snip.duration_s) * 100
                const isActiveChapter = ch.chapter_id === cardChapter?.chapter_id
                const isTimed = ch.end_s > ch.start_s
                const chapterFill =
                  currentTime <= ch.start_s
                    ? 0
                    : currentTime >= ch.end_s
                      ? 100
                      : ((currentTime - ch.start_s) / span) * 100

                return (
                  <button
                    key={ch.chapter_id}
                    type="button"
                    onClick={() => handleChapterTap(ch)}
                    style={allSameCard ? undefined : { width: `${widthPct}%` }}
                    className={`group flex min-h-[44px] ${allSameCard ? 'flex-1 min-w-0' : ''} flex-col justify-center rounded-md border px-2 py-1 text-left transition-colors ${
                      isActiveChapter
                        ? 'border-primary/60 bg-primary/10'
                        : 'border-slate-700/70 bg-surface-panel'
                    }`}
                    data-testid={allSameCard ? `chapter-${ch.chapter_id}` : `chapter-${ch.card_key}`}
                  >
                    <div className="flex items-center justify-between gap-1 text-[11px] leading-tight">
                      <span
                        className={`truncate font-semibold ${
                          isActiveChapter ? 'text-primary' : 'text-ink-mid'
                        }`}
                      >
                        {ch.title}
                      </span>
                      {hasPlayableVideo && isTimed && (
                        <span className="tinsnips-mono shrink-0 text-[10px] text-ink-low">
                          {formatTime(ch.start_s)}
                        </span>
                      )}
                    </div>
                    {hasPlayableVideo && isTimed && (
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                        <div
                          className={`h-full transition-all duration-150 ${
                            isActiveChapter ? 'bg-primary' : 'bg-slate-400'
                          }`}
                          style={{ width: `${chapterFill}%` }}
                        />
                      </div>
                    )}
                  </button>
                )
              })
            })()}
          </div>
          {snip.chapters.length === 1 && hasPlayableVideo && (
            <input
              id={`tinsnips-seek-${cardKey}`}
              name="clipSeek"
              type="range"
              min={0}
              max={snip.duration_s}
              step={0.25}
              value={currentTime}
              onChange={(e) => handleSeek(parseFloat(e.target.value))}
              aria-label="Seek clip timeline"
              className="h-3 w-full accent-cyan-400 cursor-pointer"
              style={{
                background: `linear-gradient(to right, rgba(0,240,255,0.4) ${progressPct}%, rgba(30,41,59,0.8) ${progressPct}%)`,
              }}
            />
          )}
        </div>
      )}

      {/* Thumb Controls (all >=44px) — hide Pause & Replay where nothing plays */}
      <div
        className={`grid gap-1.5 ${
          hasPlayableVideo ? 'grid-cols-4' : hasZoomTarget ? 'grid-cols-2' : 'grid-cols-1'
        }`}
      >
        {hasPlayableVideo && (
          <button
            type="button"
            onClick={() => onPausedChange(!paused)}
            className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-2 text-xs font-semibold text-ink-high active:bg-surface-hover"
            data-testid="clip-play-pause-btn"
          >
            {paused ? 'Play' : 'Pause'}
          </button>
        )}
        {hasPlayableVideo && (
          <button
            type="button"
            onClick={handleReplay}
            className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-2 text-xs font-semibold text-ink-high active:bg-surface-hover"
            data-testid="clip-replay-btn"
          >
            Replay
          </button>
        )}
        {(hasPlayableVideo || hasZoomTarget) && (
          <button
            type="button"
            onClick={() => {
              onPausedChange(true)
              setZoomOpen(true)
            }}
            className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-2 text-xs font-semibold text-ink-high active:bg-surface-hover"
            data-testid="clip-zoom-btn"
          >
            Zoom
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onPausedChange(true)
            onOpenEvidence(
              activeBlock?.criterion_ids[0] ?? cardChapter?.criterion_ids[0] ?? null,
              cardChapter?.chapter_id ?? null,
            )
          }}
          className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-2 text-xs font-semibold text-primary active:bg-surface-hover"
          data-testid="clip-evidence-btn"
        >
          Evidence
        </button>
      </div>

      {/* Fullscreen Zoom Viewer (portaled to body so card transforms never trap fixed positioning) */}
      {zoomOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex flex-col bg-black px-3 pt-[max(0.75rem,env(safe-area-inset-top,0px))] pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]"
            role="dialog"
            aria-modal="true"
            aria-label={`Zoomed clip for ${cardKey}`}
            data-testid="clip-zoom-modal"
          >
            <div className="flex items-center justify-between gap-2 pb-2">
              <span className="truncate text-xs font-semibold text-ink-high">
                {cardKey} · Zoom ({zoomScale}x)
              </span>
              <div className="flex items-center gap-1.5">
                {([1, 1.5, 2] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setZoomScale(s)}
                    className={`min-h-[44px] min-w-[44px] rounded-lg border px-2.5 text-xs font-semibold ${
                      zoomScale === s
                        ? 'border-primary bg-primary/20 text-primary'
                        : 'border-slate-700 bg-surface-panel text-ink-mid'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setZoomOpen(false)}
                  className="min-h-[44px] rounded-lg border border-slate-600 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
                  data-testid="clip-zoom-close-btn"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto rounded-xl border border-slate-800 bg-surface-base flex items-center justify-center">
              <img
                src={zoomImageUrl}
                alt={`${cardKey} zoomed frame`}
                style={{ transform: `scale(${zoomScale})`, transformOrigin: 'center center' }}
                className="max-h-full max-w-full object-contain transition-transform duration-150"
              />
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
