import React, { useEffect, useRef, useState } from 'react'
import type {
  BeforeAfterBlock,
  DemonstrationBlock,
  EvidenceSummaryBlock,
  MeasurementBlock,
  PresentationBlock,
  ReferenceActualBlock,
  SequenceBlock,
} from './presentation'

interface FormatBlockViewProps {
  block: PresentationBlock
  paused: boolean
  currentTime: number
  posterUrl: string
  onSeek: (timeS: number) => void
  onTimeUpdate: (timeS: number) => void
  onVideoError: () => void
  videoRef?: React.RefObject<HTMLVideoElement | null>
  muted?: boolean
  onToggleMuted?: () => void
  onActiveStepMediaChange?: (posterUrl: string | null) => void
}

const DemonstrationView: React.FC<{
  block: DemonstrationBlock
  paused: boolean
  onTimeUpdate: (timeS: number) => void
  onVideoError: () => void
  onSeek: (timeS: number) => void
  videoRef?: React.RefObject<HTMLVideoElement | null>
  muted: boolean
  onToggleMuted?: () => void
}> = ({
  block,
  paused,
  onTimeUpdate,
  onVideoError,
  onSeek,
  videoRef,
  muted,
  onToggleMuted,
}) => {
  const localRef = useRef<HTMLVideoElement | null>(null)
  const activeRef = videoRef ?? localRef

  useEffect(() => {
    const vid = activeRef.current
    if (!vid) return
    if (paused) {
      if (typeof vid.pause === 'function') vid.pause()
    } else if (typeof vid.play === 'function') {
      const p = vid.play() as Promise<void> | undefined
      if (p && typeof p.catch === 'function') p.catch(() => {})
    }
  }, [paused, block.block_id, activeRef])

  return (
    <div className="relative flex h-full w-full flex-col bg-surface-base" data-testid="format-demonstration">
      <div className="relative flex-1 min-h-0 overflow-hidden">
        <video
          ref={activeRef}
          key={`${block.block_id}-${block.media_url}`}
          src={block.media_url}
          poster={block.poster_url ?? undefined}
          muted={muted}
          playsInline
          autoPlay={!paused}
          loop
          preload="auto"
          onTimeUpdate={() => {
            if (activeRef.current) onTimeUpdate(activeRef.current.currentTime)
          }}
          onError={onVideoError}
          className="h-full w-full object-contain bg-black"
          data-testid="clip-video"
        />
        {block.focus_area &&
          block.focus_area.x_pct !== undefined &&
          block.focus_area.y_pct !== undefined && (
            <div
              className="pointer-events-none absolute rounded border-2 border-[#61e3db]/85 bg-[#61e3db]/10"
              style={{
                left: `${block.focus_area.x_pct}%`,
                top: `${block.focus_area.y_pct}%`,
                width: `${block.focus_area.w_pct ?? 40}%`,
                height: `${block.focus_area.h_pct ?? 20}%`,
              }}
              data-testid="demo-focus-area"
            >
              <span className="absolute -top-5 left-0 rounded bg-[#10272c] px-1.5 py-0.5 text-[10px] font-semibold text-[#61e3db] border border-[#33716f]">
                {block.focus_area.label}
              </span>
            </div>
          )}
      </div>

      {(block.has_original_audio || block.jump_to_original_s !== null) && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-800 bg-surface-panel/95 px-2 py-1.5">
          {block.has_original_audio && onToggleMuted ? (
            <button
              type="button"
              onClick={onToggleMuted}
              className={`min-h-[44px] flex-1 rounded-lg px-3 text-xs font-bold ${
                muted
                  ? 'bg-[#61e3db] text-black shadow-sm active:bg-[#8cf0ea]'
                  : 'border border-[#61e3db] bg-[#143437] text-[#61e3db]'
              }`}
              data-testid="toggle-original-audio-btn"
            >
              {muted ? 'Turn on sound' : 'Sound on (tap to mute)'}
            </button>
          ) : (
            <span className="text-[11px] text-ink-mid">Original recording</span>
          )}
          {block.jump_to_original_s !== null && (
            <button
              type="button"
              onClick={() => onSeek(block.jump_to_original_s ?? 0)}
              className="min-h-[44px] shrink-0 rounded-lg border border-slate-700 bg-surface-raised px-2.5 text-[11px] font-semibold text-ink-high"
              data-testid="jump-to-original-btn"
            >
              Jump to {Math.floor(block.jump_to_original_s)}s
            </button>
          )}
        </div>
      )}
    </div>
  )
}

const BeforeAfterView: React.FC<{
  block: BeforeAfterBlock
  paused: boolean
  currentTime: number
  onTimeUpdate: (timeS: number) => void
}> = ({ block, paused, currentTime, onTimeUpdate }) => {
  const [mode, setMode] = useState<'slider' | 'auto_wipe' | 'side_by_side'>(block.default_mode)
  const [splitPct, setSplitPct] = useState(50)
  const beforeVidRef = useRef<HTMLVideoElement | null>(null)
  const afterVidRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    setMode(block.default_mode)
    setSplitPct(50)
  }, [block.block_id, block.default_mode])

  // Auto-wipe oscillation when auto_wipe mode is active and playback is running
  useEffect(() => {
    if (mode !== 'auto_wipe' || paused) return
    let dir = 1
    const id = window.setInterval(() => {
      setSplitPct((prev) => {
        const next = prev + dir * 3
        if (next >= 90) {
          dir = -1
          return 90
        }
        if (next <= 10) {
          dir = 1
          return 10
        }
        return next
      })
    }, 60)
    return () => window.clearInterval(id)
  }, [mode, paused])

  // Synchronized playback for video comparisons
  useEffect(() => {
    const bv = beforeVidRef.current
    const av = afterVidRef.current
    for (const vid of [bv, av]) {
      if (!vid) continue
      if (paused) {
        if (typeof vid.pause === 'function') vid.pause()
      } else if (typeof vid.play === 'function') {
        const p = vid.play() as Promise<void> | undefined
        if (p && typeof p.catch === 'function') p.catch(() => {})
      }
    }
  }, [paused, mode, block.block_id])

  useEffect(() => {
    if (!block.sync_playback) return
    for (const vid of [beforeVidRef.current, afterVidRef.current]) {
      if (!vid) continue
      if (Math.abs((vid.currentTime || 0) - currentTime) > 0.35) {
        try {
          vid.currentTime = currentTime
        } catch {
          // Ignore seek errors before metadata loads
        }
      }
    }
  }, [currentTime, block.sync_playback])

  const renderSide = (
    side: BeforeAfterBlock['before'],
    ref: React.RefObject<HTMLVideoElement | null>,
    trackTime: boolean,
  ) =>
    side.media_kind === 'video' ? (
      <video
        ref={ref}
        src={side.media_url}
        poster={side.poster_url ?? undefined}
        muted
        playsInline
        autoPlay={!paused}
        loop
        preload="auto"
        onTimeUpdate={
          trackTime
            ? () => {
                if (ref.current) onTimeUpdate(ref.current.currentTime)
              }
            : undefined
        }
        className="h-full w-full object-contain bg-black"
      />
    ) : (
      <img src={side.media_url} alt={side.label} className="h-full w-full object-contain bg-black" />
    )

  return (
    <div className="flex h-full w-full flex-col bg-surface-base" data-testid="format-before-after">
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-slate-800 bg-surface-panel px-2 py-1">
        {(['slider', 'auto_wipe', 'side_by_side'] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className={`min-h-[44px] flex-1 rounded-lg border px-1.5 text-[11px] font-semibold ${
              mode === m
                ? 'border-[#61e3db] bg-[#143437] text-[#61e3db]'
                : 'border-slate-700 bg-surface-raised text-ink-mid'
            }`}
            data-testid={`ba-mode-${m}`}
          >
            {m === 'slider' ? 'Slider' : m === 'auto_wipe' ? 'Auto wipe' : 'Side-by-side'}
          </button>
        ))}
      </div>

      {mode === 'side_by_side' ? (
        <div className="grid flex-1 min-h-0 grid-cols-2 gap-1 p-1">
          <div className="relative overflow-hidden rounded border border-slate-700 bg-black">
            {renderSide(block.before, beforeVidRef, true)}
            <span className="absolute left-1.5 top-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 border border-amber-400/40">
              {block.before.label}
            </span>
          </div>
          <div className="relative overflow-hidden rounded border border-slate-700 bg-black">
            {renderSide(block.after, afterVidRef, false)}
            <span className="absolute left-1.5 top-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 border border-emerald-400/40">
              {block.after.label}
            </span>
          </div>
        </div>
      ) : (
        <div className="relative flex-1 min-h-0 overflow-hidden bg-black">
          <div className="absolute inset-0">{renderSide(block.after, afterVidRef, false)}</div>
          <div
            className="absolute inset-0"
            style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
          >
            {renderSide(block.before, beforeVidRef, true)}
          </div>
          <div
            className="pointer-events-none absolute inset-y-0 w-0.5 bg-[#ffcd85] shadow"
            style={{ left: `${splitPct}%` }}
          />
          <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 border border-amber-400/40">
            {block.before.label}
          </span>
          <span className="pointer-events-none absolute right-2 top-2 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 border border-emerald-400/40">
            {block.after.label}
          </span>
        </div>
      )}

      {mode !== 'side_by_side' && (
        <div className="flex shrink-0 items-center gap-2 border-t border-slate-800 bg-surface-panel px-2.5 py-1">
          <span className="text-[10px] text-amber-200 shrink-0">Before</span>
          <input
            type="range"
            min={0}
            max={100}
            value={splitPct}
            onChange={(e) => setSplitPct(Number(e.target.value))}
            aria-label="Before and after wipe slider"
            className="h-3 flex-1 accent-[#61e3db] cursor-pointer"
            data-testid="ba-slider"
          />
          <span className="text-[10px] text-emerald-200 shrink-0">After</span>
        </div>
      )}
    </div>
  )
}

const ReferenceActualView: React.FC<{ block: ReferenceActualBlock }> = ({ block }) => (
  <div
    className="flex h-full w-full flex-col overflow-y-auto bg-surface-base p-2 space-y-2"
    data-testid="format-reference-actual"
  >
    <div className="grid grid-cols-2 gap-2">
      <div className="rounded-lg border border-[#33716f] bg-[#101a23] p-1.5 space-y-1">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10px] font-bold uppercase text-[#61e3db]">
            {block.reference.label}
          </span>
          <span className="tinsnips-mono text-[10px] text-ink-mid">{block.reference.revision}</span>
        </div>
        <img
          src={block.reference.media_url}
          alt={block.reference.label}
          className="h-auto max-h-[360px] w-full rounded bg-black object-contain"
        />
        {block.reference.notes && (
          <p className="text-[11px] leading-tight text-ink-mid">{block.reference.notes}</p>
        )}
      </div>
      <div className="rounded-lg border border-slate-700 bg-[#101a23] p-1.5 space-y-1">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10px] font-bold uppercase text-[#ffcd85]">
            {block.actual.label}
          </span>
          <span className="tinsnips-mono text-[10px] text-ink-mid">{block.actual.revision}</span>
        </div>
        <img
          src={block.actual.media_url}
          alt={block.actual.label}
          className="h-auto max-h-[360px] w-full rounded bg-black object-contain"
        />
        {block.actual.notes && (
          <p className="text-[11px] leading-tight text-ink-mid">{block.actual.notes}</p>
        )}
      </div>
    </div>
    {block.differences.length > 0 && (
      <ul className="rounded-lg border border-slate-800 bg-surface-panel px-2.5 py-1.5 text-[11px] text-ink-high space-y-0.5 list-disc list-inside">
        {block.differences.map((d, i) => (
          <li key={i}>{d}</li>
        ))}
      </ul>
    )}
  </div>
)

const MeasurementView: React.FC<{ block: MeasurementBlock }> = ({ block }) => (
  <div
    className="flex h-full w-full flex-col overflow-y-auto bg-surface-base p-2 space-y-1.5"
    data-testid="format-measurement"
  >
    {block.rows.map((row) => {
      const badgeCls =
        row.status === 'within_threshold'
          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
          : row.status === 'exceeded'
            ? 'border-rose-500/40 bg-rose-500/15 text-rose-200'
            : row.status === 'untested'
              ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
              : 'border-slate-700 bg-surface-raised text-ink-mid'
      return (
        <div
          key={row.metric_id}
          className="rounded-lg border border-slate-800 bg-surface-panel p-2 text-xs space-y-1"
          data-testid={`measurement-row-${row.metric_id}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-ink-high">{row.label}</span>
            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badgeCls}`}>
              {row.status.replace('_', ' ')}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-[11px]">
            <div>
              <span className="text-ink-low">Expected: </span>
              <span className="tinsnips-mono text-ink-high">
                {row.expected}
                {row.unit}
              </span>
            </div>
            <div>
              <span className="text-ink-low">Observed: </span>
              <span className="tinsnips-mono font-bold text-[#61e3db]">
                {row.observed}
                {row.unit}
              </span>
            </div>
            <div>
              <span className="text-ink-low">Diff: </span>
              <span className="tinsnips-mono text-ink-high">{row.difference}</span>
            </div>
          </div>
          {row.threshold !== null && (
            <div className="text-[11px] text-amber-200">Threshold: {row.threshold}</div>
          )}
          <div className="text-[10px] text-ink-mid">
            {row.context} · Source: {row.source_label}
          </div>
        </div>
      )
    })}
  </div>
)

const SequenceView: React.FC<{
  block: SequenceBlock
  onSeek: (timeS: number) => void
  onActiveStepMediaChange?: (posterUrl: string | null) => void
}> = ({ block, onSeek, onActiveStepMediaChange }) => {
  const hasMediaSteps = block.steps.some((s) => Boolean(s.media_url))
  const [activeStepId, setActiveStepId] = useState<string>(block.steps[0]?.step_id ?? '')

  useEffect(() => {
    setActiveStepId(block.steps[0]?.step_id ?? '')
  }, [block.block_id])

  const activeStep = block.steps.find((s) => s.step_id === activeStepId) ?? block.steps[0]

  useEffect(() => {
    if (onActiveStepMediaChange) {
      onActiveStepMediaChange(activeStep?.poster_url ?? activeStep?.media_url ?? null)
    }
  }, [activeStep?.step_id, activeStep?.poster_url, activeStep?.media_url, onActiveStepMediaChange])

  if (hasMediaSteps && activeStep) {
    return (
      <div
        className="flex h-full w-full flex-col bg-surface-base"
        data-testid="format-sequence-pictures"
      >
        <div className="tinsnips-no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-800 bg-surface-panel px-2 py-1">
          {block.steps.map((step, idx) => {
            const isSel = step.step_id === activeStep.step_id
            return (
              <button
                key={step.step_id}
                type="button"
                onClick={() => setActiveStepId(step.step_id)}
                className={`min-h-[44px] shrink-0 rounded-lg border px-2.5 text-[11px] font-semibold ${
                  isSel
                    ? 'border-[#61e3db] bg-[#143437] text-[#61e3db]'
                    : 'border-slate-700 bg-surface-raised text-ink-mid'
                }`}
                data-testid={`sequence-picture-step-${idx + 1}`}
              >
                {step.timestamp_label}
              </button>
            )
          })}
        </div>
        <div className="relative flex-1 min-h-0 overflow-hidden bg-black p-1">
          {activeStep.media_url ? (
            <img
              src={activeStep.media_url}
              alt={activeStep.media_caption ?? activeStep.action}
              className="h-full w-full object-contain"
            />
          ) : (
            <div className="flex h-full items-center justify-center p-3 text-xs text-ink-mid">
              {activeStep.observation}
            </div>
          )}
        </div>
        <div className="shrink-0 border-t border-slate-800 bg-surface-panel px-2.5 py-1.5 text-[11px]">
          <div className="font-semibold text-ink-high">{activeStep.action}</div>
          <div className="text-ink-mid">{activeStep.observation}</div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="flex w-full flex-col bg-surface-base p-2 space-y-1.5"
      data-testid="format-sequence"
    >
      {block.steps.map((step) => (
        <button
          key={step.step_id}
          type="button"
          onClick={() => {
            if (step.timestamp_s !== null) onSeek(step.timestamp_s)
          }}
          className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
            step.decisive
              ? 'border-[#61e3db] bg-[#10272c] ring-1 ring-[#61e3db]/50'
              : 'border-slate-800 bg-surface-panel'
          }`}
          data-testid={step.decisive ? `sequence-decisive-${step.step_id}` : `sequence-step-${step.step_id}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="tinsnips-mono text-[11px] font-bold text-[#61e3db]">
              {step.timestamp_label} · {step.actor}
            </span>
            {step.decisive && (
              <span className="rounded bg-[#61e3db] px-1.5 py-0.5 text-[10px] font-bold uppercase text-black">
                Decisive
              </span>
            )}
          </div>
          <div className="mt-0.5 text-xs font-semibold text-ink-high">{step.action}</div>
          <div className="text-[11px] text-ink-mid">{step.observation}</div>
        </button>
      ))}
    </div>
  )
}

const EvidenceSummaryView: React.FC<{ block: EvidenceSummaryBlock }> = ({ block }) => (
  <div
    className="flex w-full flex-col bg-surface-base p-2.5 space-y-2 text-xs"
    data-testid="format-evidence-summary"
  >
    {block.fallback_reason !== 'primary' && (
      <div className="rounded-lg border border-amber-400/50 bg-[#352c20] px-2.5 py-1.5 font-semibold text-[#ffcd85]">
        {block.fallback_reason === 'missing_media'
          ? 'Media missing — shown as summary only (not proven)'
          : block.fallback_reason === 'blocked_capture'
            ? 'Capture blocked — cannot be treated as pass'
            : 'Clip render unavailable — honest packet summary'}
      </div>
    )}

    {block.supported_claims.length > 0 && (
      <div className="space-y-1">
        <div className="ts-rev-caps text-[10px] text-[#61e3db]">Supported claims</div>
        {block.supported_claims.map((c) => (
          <div key={c.claim_id} className="rounded border border-slate-800 bg-surface-panel px-2 py-1.5">
            <span className="mr-1.5 rounded bg-slate-800 px-1 py-0.5 text-[10px] uppercase text-ink-mid">
              {c.basis}
            </span>
            <span className="text-ink-high">{c.text}</span>
          </div>
        ))}
      </div>
    )}

    {block.unresolved_checks.length > 0 && (
      <div className="space-y-1">
        <div className="ts-rev-caps text-[10px] text-[#ffcd85]">Unresolved checks</div>
        {block.unresolved_checks.map((u) => (
          <div
            key={u.criterion_id}
            className="rounded border border-[#463c2c] bg-[#211f1b] px-2 py-1.5 text-[#f1e3cc]"
          >
            <strong className="tinsnips-mono text-[#ffcd85]">{u.criterion_id}</strong> ({u.state}):{' '}
            {u.gap}
          </div>
        ))}
      </div>
    )}

    {block.reconstruction_disclaimer && (
      <div className="rounded border border-slate-700 bg-surface-panel px-2 py-1.5 text-[11px] italic text-ink-mid">
        {block.reconstruction_disclaimer}
      </div>
    )}
  </div>
)

export const FormatBlockView: React.FC<FormatBlockViewProps> = ({
  block,
  paused,
  currentTime,
  onSeek,
  onTimeUpdate,
  onVideoError,
  videoRef,
  muted = true,
  onToggleMuted,
  onActiveStepMediaChange,
}) => {
  switch (block.format) {
    case 'demonstration':
      return (
        <DemonstrationView
          block={block}
          paused={paused}
          onTimeUpdate={onTimeUpdate}
          onVideoError={onVideoError}
          onSeek={onSeek}
          videoRef={videoRef}
          muted={muted}
          onToggleMuted={onToggleMuted}
        />
      )
    case 'before_after':
      return (
        <BeforeAfterView
          block={block}
          paused={paused}
          currentTime={currentTime}
          onTimeUpdate={onTimeUpdate}
        />
      )
    case 'reference_actual':
      return <ReferenceActualView block={block} />
    case 'measurement':
      return <MeasurementView block={block} />
    case 'sequence':
      return (
        <SequenceView
          block={block}
          onSeek={onSeek}
          onActiveStepMediaChange={onActiveStepMediaChange}
        />
      )
    case 'evidence_summary':
      return <EvidenceSummaryView block={block} />
  }
}
