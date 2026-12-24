import React from 'react'
import type { MeasurementBlock, MeasurementRow } from '../../presentation'

interface MeasurementViewProps {
  block: MeasurementBlock
  onOpenOriginal: (block: MeasurementBlock) => void
}

function rowBadge(status: MeasurementRow['status']): { label: string; cls: string } {
  switch (status) {
    case 'within_threshold':
      return {
        label: 'Within threshold',
        cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200',
      }
    case 'exceeded':
      return {
        label: 'Exceeded',
        cls: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
      }
    case 'untested':
      return {
        label: 'Untested',
        cls: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
      }
    case 'informational':
    default:
      return {
        label: 'Informational',
        cls: 'border-slate-700 bg-surface-raised text-ink-mid',
      }
  }
}

export const MeasurementView: React.FC<MeasurementViewProps> = ({
  block,
  onOpenOriginal,
}) => {
  return (
    <div
      className="space-y-2 rounded-xl border border-slate-700/80 bg-surface-panel p-2.5"
      data-testid={`format-measurement-${block.block_id}`}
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
          data-testid={`measurement-open-original-${block.block_id}`}
        >
          Open source
        </button>
      </div>

      <div className="space-y-1.5">
        {block.rows.map((row) => {
          const badge = rowBadge(row.status)
          return (
            <div
              key={row.metric_id}
              className="rounded-lg border border-slate-800 bg-surface-base p-2 space-y-1"
              data-testid={`measurement-row-${row.metric_id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink-high">{row.label}</span>
                <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}>
                  {badge.label}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 text-[11px]">
                {row.expected && <div>
                  <div className="text-[10px] text-ink-low">Expected</div>
                  <div className="font-mono text-ink-high">
                    {row.expected}
                    {row.unit ? ` ${row.unit}` : ''}
                  </div>
                </div>}
                <div>
                  <div className="text-[10px] text-ink-low">Observed</div>
                  <div className="font-mono text-ink-high">
                    {row.observed}
                    {row.unit ? ` ${row.unit}` : ''}
                  </div>
                </div>
                {row.difference && <div>
                  <div className="text-[10px] text-ink-low">Difference</div>
                  <div className="font-mono text-primary">{row.difference}</div>
                </div>}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-ink-mid">
                <span>{row.context}</span>
                <span>
                  {row.threshold ? `Threshold: ${row.threshold} · ` : ''}
                  Source: {row.source_label}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
