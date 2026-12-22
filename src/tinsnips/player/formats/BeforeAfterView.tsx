import React, { useEffect, useRef, useState } from 'react'
import type { BeforeAfterBlock } from '../../presentation'

interface BeforeAfterViewProps {
  block: BeforeAfterBlock
  currentTime: number
  paused: boolean
  onOpenOriginal: (block: BeforeAfterBlock) => void
}

type CompareMode = 'slider' | 'auto_wipe' | 'side_by_side'

export const BeforeAfterView: React.FC<BeforeAfterViewProps> = ({
  block,
  currentTime,
  paused,
  onOpenOriginal,
}) => {
  const [mode, setMode] = useState<CompareMode>(block.default_mode)
  const [sliderPct, setSliderPct] = useState(50)
  const [autoWipePct, setAutoWipePct] = useState(50)
  const beforeVidRef = useRef<HTMLVideoElement | null>(null)
  const afterVidRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    setMode(block.default_mode)
  }, [block.block_id, block.default_mode])

  useEffect(() => {
    if (mode !== 'auto_wipe' || paused) return
    const id = window.setInterval(() => {
      setAutoWipePct((prev) => (prev >= 85 ? 15 : prev + 5))
    }, 180)
    return () => window.clearInterval(id)
  }, [mode, paused])

  const start = block.original_time_range?.start_s ?? 0
  const end = block.original_time_range && block.original_time_range.end_s > start
    ? block.original_time_range.end_s : Infinity
  const target = Math.min(end, start + currentTime)

  useEffect(() => {
    if (!block.sync_playback) return
    for (const vid of [beforeVidRef.current, afterVidRef.current]) {
      if (vid?.readyState && Math.abs(vid.currentTime - target) > (paused ? 0.001 : 0.45)) {
        vid.currentTime = target
      }
    }
  }, [block.sync_playback, target, paused, mode])

  useEffect(() => {
    for (const vid of [beforeVidRef.current, afterVidRef.current]) {
      if (!vid) continue
      if (paused) vid.pause()
      else if (block.sync_playback) vid.play()?.catch(() => {})
    }
  }, [block.sync_playback, paused, mode, block.before.media_url, block.after.media_url])

  const activeWipePct = mode === 'auto_wipe' ? autoWipePct : sliderPct

  const renderSide = (
    side: BeforeAfterBlock['before'],
    role: 'before' | 'after',
    refObj: React.RefObject<HTMLVideoElement>,
  ) =>
    side.media_kind === 'video' ? (
      <video
        ref={refObj}
        controls={!block.sync_playback}
        onLoadedMetadata={(event) => { event.currentTarget.currentTime = target }}
        onTimeUpdate={({ currentTarget: video }) => {
          if (video.currentTime < start) video.currentTime = start
          if (video.currentTime >= end) {
            video.pause()
            video.currentTime = start
          }
        }}
        src={side.media_url}
        poster={side.poster_url ?? undefined}
        muted
        playsInline
        preload="metadata"
        className="h-full w-full object-contain bg-surface-base"
        data-testid={`before-after-${role}-video`}
      />
    ) : (
      <img
        src={side.media_url}
        alt={side.label}
        className="h-full w-full object-contain bg-surface-base"
        data-testid={`before-after-${role}-img`}
      />
    )

  return (
    <div
      className="space-y-2 rounded-xl border border-slate-700/80 bg-surface-panel p-2.5"
      data-testid={`format-before-after-${block.block_id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-ink-high">{block.title}</div>
          <div className="text-[11px] text-ink-mid">{block.summary}</div>
        </div>
        <button
          type="button"
          onClick={() => onOpenOriginal(block)}
          className="min-h-[36px] rounded-lg border border-primary/50 bg-primary/10 px-2.5 text-[11px] font-semibold text-primary"
          data-testid={`before-after-open-original-${block.block_id}`}
        >
          Open original
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ['slider', 'Slider'],
            ['auto_wipe', 'Auto wipe'],
            ['side_by_side', 'Side by side'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setMode(key)}
            aria-pressed={mode === key}
            className={`min-h-[34px] rounded-lg border px-2.5 text-[11px] font-semibold ${
              mode === key
                ? 'border-primary bg-primary/15 text-primary'
                : 'border-slate-700 bg-surface-raised text-ink-mid'
            }`}
            data-testid={`before-after-mode-${key}`}
          >
            {label}
          </button>
        ))}
      </div>

      {mode === 'side_by_side' ? (
        <div className="grid grid-cols-2 gap-2" data-testid="before-after-side-by-side">
          <div className="space-y-1 rounded-lg border border-slate-800 bg-surface-base p-1.5">
            <div className="flex items-center justify-between gap-1 text-[10px]">
              <span className="font-semibold text-amber-200">{block.before.label}</span>
              {block.before.build_revision && (
                <span className="font-mono text-ink-low">{block.before.build_revision}</span>
              )}
            </div>
            <div className="h-[190px] overflow-hidden rounded">
              {renderSide(block.before, 'before', beforeVidRef)}
            </div>
          </div>
          <div className="space-y-1 rounded-lg border border-slate-800 bg-surface-base p-1.5">
            <div className="flex items-center justify-between gap-1 text-[10px]">
              <span className="font-semibold text-emerald-200">{block.after.label}</span>
              {block.after.build_revision && (
                <span className="font-mono text-ink-low">{block.after.build_revision}</span>
              )}
            </div>
            <div className="h-[190px] overflow-hidden rounded">
              {renderSide(block.after, 'after', afterVidRef)}
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-1.5" data-testid="before-after-overlay">
          <div className="relative h-[230px] w-full overflow-hidden rounded-xl border border-slate-800 bg-surface-base">
            <div className="absolute inset-0">
              {renderSide(block.after, 'after', afterVidRef)}
            </div>
            <div
              className="absolute inset-0 overflow-hidden"
              style={{ clipPath: `inset(0 ${100 - activeWipePct}% 0 0)` }}
            >
              {renderSide(block.before, 'before', beforeVidRef)}
            </div>
            <div
              className="pointer-events-none absolute inset-y-0 w-0.5 bg-primary"
              style={{ left: `${activeWipePct}%` }}
            />
            <span className="pointer-events-none absolute left-2 top-2 rounded bg-surface-base/90 px-2 py-0.5 text-[10px] font-semibold text-amber-200 border border-slate-700">
              {block.before.label}
              {block.before.build_revision ? ` · ${block.before.build_revision}` : ''}
            </span>
            <span className="pointer-events-none absolute right-2 top-2 rounded bg-surface-base/90 px-2 py-0.5 text-[10px] font-semibold text-emerald-200 border border-slate-700">
              {block.after.label}
              {block.after.build_revision ? ` · ${block.after.build_revision}` : ''}
            </span>
          </div>
          {mode === 'slider' && (
            <label className="flex items-center gap-2 text-[11px] text-ink-mid">
              <span className="shrink-0">Wipe</span>
              <input
                type="range"
                min={0}
                max={100}
                value={sliderPct}
                onChange={(e) => setSliderPct(Number(e.target.value))}
                aria-label="Before and after comparison slider"
                className="w-full accent-cyan-400"
                data-testid="before-after-slider-input"
              />
              <span className="w-9 text-right font-mono">{sliderPct}%</span>
            </label>
          )}
        </div>
      )}
    </div>
  )
}
