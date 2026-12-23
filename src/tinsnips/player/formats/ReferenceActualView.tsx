import React from 'react'
import type { ReferenceActualBlock } from '../../presentation'

interface ReferenceActualViewProps {
  block: ReferenceActualBlock
  onOpenOriginal: (block: ReferenceActualBlock) => void
}

export const ReferenceActualView: React.FC<ReferenceActualViewProps> = ({
  block,
  onOpenOriginal,
}) => {
  const renderFrame = (
    side: ReferenceActualBlock['reference'],
    role: 'reference' | 'actual',
  ) =>
    side.media_kind === 'video' ? (
      <video
        src={side.media_url}
        poster={side.poster_url ?? undefined}
        muted
        playsInline
        controls
        className="h-[180px] w-full rounded bg-surface-base object-contain"
        data-testid={`ref-actual-${role}-video`}
      />
    ) : (
      <img
        src={side.media_url}
        alt={side.label}
        className="h-[180px] w-full rounded bg-surface-base object-contain"
        data-testid={`ref-actual-${role}-img`}
      />
    )

  return (
    <div
      className="space-y-2 rounded-xl border border-slate-700/80 bg-surface-panel p-2.5"
      data-testid={`format-reference-actual-${block.block_id}`}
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
          data-testid={`ref-actual-open-original-${block.block_id}`}
        >
          Open original
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1 rounded-lg border border-slate-800 bg-surface-base p-1.5">
          <div className="flex items-center justify-between gap-1 text-[10px]">
            <span className="font-semibold text-sky-200">{block.reference.label}</span>
            <span className="font-mono text-ink-low">{block.reference.revision}</span>
          </div>
          {renderFrame(block.reference, 'reference')}
          {block.reference.notes && (
            <p className="text-[11px] text-ink-mid">{block.reference.notes}</p>
          )}
        </div>

        <div className="space-y-1 rounded-lg border border-slate-800 bg-surface-base p-1.5">
          <div className="flex items-center justify-between gap-1 text-[10px]">
            <span className="font-semibold text-emerald-200">{block.actual.label}</span>
            <span className="font-mono text-ink-low">{block.actual.revision}</span>
          </div>
          {renderFrame(block.actual, 'actual')}
          {block.actual.notes && (
            <p className="text-[11px] text-ink-mid">{block.actual.notes}</p>
          )}
        </div>
      </div>

      {block.differences.length > 0 && (
        <div className="rounded-lg border border-slate-800 bg-surface-base p-2 space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-ink-low">
            Visible differences
          </div>
          <ul className="list-disc pl-4 space-y-0.5 text-xs text-ink-high">
            {block.differences.map((diff, idx) => (
              <li key={idx}>{diff}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
