import React from 'react'
import type { SequenceBlock } from '../../presentation'

interface SequenceViewProps {
  block: SequenceBlock
  currentTime: number
  onSeek: (timeS: number) => void
  onOpenOriginal: (block: SequenceBlock) => void
}

export const SequenceView: React.FC<SequenceViewProps> = ({
  block,
  currentTime,
  onSeek,
  onOpenOriginal,
}) => {
  const activeStepId = (() => {
    let chosen: string | null = null
    for (const step of block.steps) {
      if (step.timestamp_s !== null && step.timestamp_s <= currentTime) {
        chosen = step.step_id
      }
    }
    return chosen ?? block.steps[0]?.step_id ?? null
  })()

  return (
    <div
      className="space-y-2 rounded-xl border border-slate-700/80 bg-surface-panel p-2.5"
      data-testid={`format-sequence-${block.block_id}`}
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
          data-testid={`sequence-open-original-${block.block_id}`}
        >
          Open original
        </button>
      </div>

      <ol className="space-y-1.5">
        {block.steps.map((step) => {
          const isActive = step.step_id === activeStepId
          return (
            <li
              key={step.step_id}
              className={`rounded-lg border p-2 transition-colors ${
                step.decisive
                  ? 'border-amber-400/60 bg-amber-400/10'
                  : isActive
                    ? 'border-primary/50 bg-primary/10'
                    : 'border-slate-800 bg-surface-base'
              }`}
              data-testid={`sequence-step-${step.step_id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  {step.timestamp_s !== null ? (
                    <button
                      type="button"
                      onClick={() => onSeek(step.timestamp_s!)}
                      className="rounded border border-slate-700 bg-surface-raised px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary"
                    >
                      {step.timestamp_label}
                    </button>
                  ) : (
                    <span className="rounded border border-slate-700 bg-surface-raised px-1.5 py-0.5 font-mono text-[10px] text-ink-mid">
                      {step.timestamp_label}
                    </span>
                  )}
                  <span className="text-[11px] font-semibold text-ink-high">{step.actor}</span>
                </div>
                {step.decisive && (
                  <span
                    className="rounded border border-amber-400/60 bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-bold uppercase text-amber-200"
                    data-testid="sequence-decisive-badge"
                  >
                    Decisive moment
                  </span>
                )}
              </div>
              <div className="mt-1 text-xs font-medium text-ink-high">{step.action}</div>
              <div className="text-[11px] text-ink-mid">{step.observation}</div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
