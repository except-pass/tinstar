import React from 'react'

interface SampleBannerProps {
  onResetSample: () => void
  isSample: boolean
  hasRealFootage?: boolean
}

export const SampleBanner: React.FC<SampleBannerProps> = ({
  onResetSample,
  isSample,
  hasRealFootage = false,
}) => {
  if (!isSample) return null
  return (
    <header
      className="sticky top-0 z-30 shrink-0 border-b border-amber-400/30 bg-surface-panel/95 backdrop-blur px-3 py-1.5"
      data-testid="sample-banner"
    >
      <div className="mx-auto flex max-w-[460px] items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="inline-flex shrink-0 items-center rounded bg-amber-400/20 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300 border border-amber-400/40">
            TinSnips
          </span>
          <p className="text-[11px] leading-tight font-medium text-amber-200">
            {hasRealFootage
              ? 'Real footage, simulated review. Nothing here changes a real card.'
              : 'Sample. Nothing here changes a real card.'}
          </p>
        </div>
        <button
          type="button"
          onClick={onResetSample}
          className="min-h-[44px] shrink-0 rounded-md border border-slate-600/80 bg-surface-raised px-3 text-xs font-semibold text-ink-high active:bg-surface-hover"
          data-testid="reset-sample-btn"
        >
          Reset sample
        </button>
      </div>
    </header>
  )
}
