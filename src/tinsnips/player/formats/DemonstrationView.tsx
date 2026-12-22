import React, { useEffect, useRef, useState } from 'react'
import { isTimeInSilentStretch, type DemonstrationBlock } from '../../presentation'

interface DemonstrationViewProps {
  block: DemonstrationBlock
  currentTime: number
  paused: boolean
  onTimeUpdate: (localTimeS: number) => void
  onOpenOriginal: (block: DemonstrationBlock) => void
}

export function formatPlayerTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${r.toString().padStart(2, '0')}`
}

export const DemonstrationView: React.FC<DemonstrationViewProps> = ({
  block,
  currentTime,
  paused,
  onTimeUpdate,
  onOpenOriginal,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [mediaFailed, setMediaFailed] = useState(false)
  const [audioMuted, setAudioMuted] = useState(!block.has_original_audio)
  const [zoomed, setZoomed] = useState(false)

  const rangeStart = block.original_time_range?.start_s ?? 0
  const rangeEnd = block.original_time_range?.end_s ?? 0
  const hasRange = block.original_time_range !== null && rangeEnd > rangeStart
  const targetSourceTime = hasRange
    ? Math.min(rangeEnd, rangeStart + Math.max(0, currentTime))
    : Math.max(0, currentTime)

  const mediaStart = block.media_start_s ?? rangeStart
  const mediaEnd = mediaStart + rangeEnd - rangeStart
  const mediaTime = hasRange ? mediaStart + (targetSourceTime - rangeStart) : targetSourceTime

  const silentStretch = isTimeInSilentStretch(block.silent_stretches, currentTime)

  useEffect(() => {
    setMediaFailed(false)
    setAudioMuted(!block.has_original_audio)
  }, [block.block_id, block.media_url, block.has_original_audio])

  useEffect(() => {
    const vid = videoRef.current
    if (!vid || mediaFailed || !vid.readyState) return
    if (Math.abs(vid.currentTime - mediaTime) > (paused ? 0.001 : 0.45)) {
      vid.currentTime = mediaTime
    }
  }, [mediaTime, mediaFailed, paused])

  useEffect(() => {
    const vid = videoRef.current
    if (!vid || mediaFailed) return
    if (paused) {
      if (typeof vid.pause === 'function') vid.pause()
    } else if (typeof vid.play === 'function') {
      const promise = vid.play() as Promise<void> | undefined
      if (promise && typeof promise.catch === 'function') {
        promise.catch(() => {
          // Autoplay may require a direct user gesture
        })
      }
    }
  }, [paused, mediaFailed, block.media_url])

  const handleVideoTimeUpdate = () => {
    const vid = videoRef.current
    if (!vid) return
    if (hasRange && vid.currentTime >= mediaEnd) {
      try {
        vid.currentTime = mediaStart
      } catch {
        // Ignore
      }
      onTimeUpdate(0)
      return
    }
    const local = hasRange ? Math.max(0, vid.currentTime - mediaStart) : vid.currentTime
    onTimeUpdate(local)
  }

  return (
    <div
      className="space-y-2 rounded-xl border border-slate-700/80 bg-surface-panel p-2.5"
      data-testid={`format-demonstration-${block.block_id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-ink-high">{block.title}</div>
          <div className="text-[11px] text-ink-mid">{block.summary}</div>
        </div>
        <div className="flex items-center gap-1.5">
          {block.has_original_audio && (
            <button
              type="button"
              onClick={() => setAudioMuted((m) => !m)}
              className="min-h-[36px] rounded-lg border border-slate-700 bg-surface-raised px-2.5 text-[11px] font-semibold text-ink-high"
              data-testid="demo-audio-toggle"
            >
              {audioMuted ? 'Sound Off' : 'Original Audio'}
            </button>
          )}
          {block.focus_area && (
            <button
              type="button"
              onClick={() => setZoomed((z) => !z)}
              aria-pressed={zoomed}
              className="min-h-[36px] rounded-lg border border-slate-700 bg-surface-raised px-2.5 text-[11px] font-semibold text-ink-high"
              data-testid="demo-zoom-toggle"
            >
              {zoomed ? 'Reset Zoom' : `Zoom: ${block.focus_area.label}`}
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenOriginal(block)}
            className="min-h-[36px] rounded-lg border border-primary/50 bg-primary/10 px-2.5 text-[11px] font-semibold text-primary"
            data-testid={`demo-open-original-${block.block_id}`}
          >
            Original @ {formatPlayerTime(targetSourceTime)}
          </button>
        </div>
      </div>

      {silentStretch && (
        <div
          className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1 text-[11px] font-medium text-sky-200"
          data-testid="silent-stretch-indicator"
        >
          Narration silent — original audio playing: {silentStretch.reason}
        </div>
      )}

      <div className="relative overflow-hidden rounded-xl border border-slate-800 bg-surface-base">
        {!mediaFailed ? (
          <video
            ref={videoRef}
            key={block.media_url}
            src={block.media_url}
            poster={block.poster_url ?? undefined}
            muted={audioMuted}
            playsInline
            preload="metadata"
            onLoadedMetadata={(event) => { event.currentTarget.currentTime = mediaTime }}
            onTimeUpdate={handleVideoTimeUpdate}
            onError={() => setMediaFailed(true)}
            style={
              zoomed && block.focus_area
                ? {
                    transform: 'scale(1.5)',
                    transformOrigin: `${(block.focus_area.x_pct ?? 25) + (block.focus_area.w_pct ?? 50) / 2}% ${(block.focus_area.y_pct ?? 25) + (block.focus_area.h_pct ?? 50) / 2}%`,
                  }
                : undefined
            }
            className="max-h-[280px] w-full object-contain bg-surface-base transition-transform duration-200"
            data-testid="demo-video"
          />
        ) : (
          <div
            className="flex min-h-[160px] flex-col items-center justify-center p-4 text-center"
            data-testid="demo-media-fallback"
          >
            {block.poster_url ? (
              <img
                src={block.poster_url}
                alt={block.title}
                className="max-h-[200px] rounded-lg object-contain"
              />
            ) : null}
            <p className="mt-2 text-xs text-amber-200">
              Video stream unavailable in this view ({formatPlayerTime(targetSourceTime)}). Use Original link to inspect source.
            </p>
          </div>
        )}

        {block.focus_area &&
          typeof block.focus_area.x_pct === 'number' &&
          typeof block.focus_area.y_pct === 'number' &&
          typeof block.focus_area.w_pct === 'number' &&
          typeof block.focus_area.h_pct === 'number' && (
            <div
              className="pointer-events-none absolute rounded border-2 border-primary/80 bg-primary/10"
              style={{
                left: `${block.focus_area.x_pct}%`,
                top: `${block.focus_area.y_pct}%`,
                width: `${block.focus_area.w_pct}%`,
                height: `${block.focus_area.h_pct}%`,
              }}
              data-testid="demo-focus-box"
            >
              <span className="inline-block rounded-br bg-primary px-1.5 py-0.5 text-[10px] font-bold text-black">
                {block.focus_area.label}
              </span>
            </div>
          )}
      </div>

      {hasRange && (
        <div className="flex items-center justify-between text-[11px] text-ink-low">
          <span>
            Original range: {formatPlayerTime(rangeStart)} – {formatPlayerTime(rangeEnd)}
          </span>
          <span>Original time: {formatPlayerTime(targetSourceTime)}</span>
        </div>
      )}
    </div>
  )
}
