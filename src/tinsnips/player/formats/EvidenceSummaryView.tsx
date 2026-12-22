import React from 'react'
import type { EvidenceSummaryBlock } from '../../presentation'
import type { ChapterFallbackNotice } from '../types'

interface EvidenceSummaryViewProps {
  block: EvidenceSummaryBlock
  fallbackOverride?: ChapterFallbackNotice | null
  accessAllowed: boolean
  onOpenOriginal?: (block: EvidenceSummaryBlock) => void
}

function fallbackHeader(
  reason: EvidenceSummaryBlock['fallback_reason'],
  override?: ChapterFallbackNotice | null,
): { label: string; cls: string; note: string | null } {
  if (override?.kind === 'access_denied') {
    return {
      label: 'Access closed',
      cls: 'border-rose-500/50 bg-rose-500/15 text-rose-200',
      note: override.reason,
    }
  }
  if (override?.kind === 'stale_build') {
    return {
      label: 'Outdated clip (build changed)',
      cls: 'border-amber-500/50 bg-amber-500/15 text-amber-200',
      note: override.reason,
    }
  }
  if (override?.kind === 'render_failed' || reason === 'render_failed') {
    return {
      label: 'Clip generation failed',
      cls: 'border-rose-500/50 bg-rose-500/15 text-rose-200',
      note: override?.reason ?? null,
    }
  }
  if (override?.kind === 'missing_media' || reason === 'missing_media') {
    return {
      label: 'Missing media',
      cls: 'border-amber-500/50 bg-amber-500/15 text-amber-200',
      note: override?.reason ?? null,
    }
  }
  if (reason === 'blocked_capture') {
    return {
      label: 'Capture blocked',
      cls: 'border-amber-500/50 bg-amber-500/15 text-amber-200',
      note: override?.reason ?? null,
    }
  }
  return {
    label: 'Evidence summary',
    cls: 'border-sky-500/50 bg-sky-500/15 text-sky-200',
    note: null,
  }
}

export const EvidenceSummaryView: React.FC<EvidenceSummaryViewProps> = ({
  block,
  fallbackOverride,
  accessAllowed,
  onOpenOriginal,
}) => {
  const header = fallbackHeader(block.fallback_reason, fallbackOverride)
  const visible = accessAllowed && fallbackOverride?.kind !== 'access_denied' &&
    fallbackOverride?.kind !== 'stale_build'

  return (
    <div
      className="space-y-2.5 rounded-xl border border-slate-700/80 bg-surface-panel p-3"
      data-testid={`format-evidence-summary-${block.block_id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-ink-high">{block.title}</div>
          <div className="text-[11px] text-ink-mid">{visible ? block.summary : fallbackOverride?.reason ?? 'Access closed'}</div>
        </div>
        <span className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${header.cls}`}>
          {header.label}
        </span>
      </div>

      {header.note && (
        <div
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-100"
          data-testid="evidence-summary-reason"
        >
          {header.note}
        </div>
      )}

      {visible && block.supported_claims.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-ink-low">
            Supported claims
          </div>
          <ul className="space-y-1">
            {block.supported_claims.map((claim) => (
              <li
                key={claim.claim_id}
                className="flex items-start justify-between gap-2 rounded-lg border border-slate-800 bg-surface-base px-2.5 py-1.5 text-xs text-ink-high"
              >
                <span>{claim.text}</span>
                <span className="shrink-0 rounded border border-slate-700 bg-surface-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-mid">
                  {claim.basis}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {visible && block.unresolved_checks.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-amber-200">
            Unresolved checks
          </div>
          <ul className="space-y-1">
            {block.unresolved_checks.map((chk) => (
              <li
                key={chk.criterion_id}
                className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-100"
              >
                <span className="font-mono font-semibold">{chk.criterion_id}</span>
                {' · '}
                <span className="uppercase text-[10px]">{chk.state}</span>
                {': '}
                {chk.gap}
              </li>
            ))}
          </ul>
        </div>
      )}

      {visible && block.sources.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-ink-low">
            Sources
          </div>
          <div className="space-y-1">
            {block.sources.map((src, idx) => (
              <div
                key={src.evidence_id ?? `${src.label}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-surface-base px-2.5 py-1.5 text-[11px]"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-ink-high">{src.label}</div>
                  {src.access_note && (
                    <div className="text-ink-mid">{src.access_note}</div>
                  )}
                </div>
                {src.url && onOpenOriginal ? (
                  <button
                    type="button"
                    onClick={() => onOpenOriginal({
                      ...block,
                      sources: [src],
                      source_evidence_ids: src.evidence_id ? [src.evidence_id] : [],
                    })}
                    className="min-h-[32px] rounded border border-primary/50 bg-primary/10 px-2 text-[11px] font-semibold text-primary"
                  >
                    Open source
                  </button>
                ) : (
                  <span className="text-[10px] text-ink-low">
                    No direct media URL
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {visible && block.reconstruction_disclaimer && (
        <div
          className="rounded-lg border border-slate-700 bg-surface-base px-2.5 py-1.5 text-[11px] text-ink-mid"
          data-testid="evidence-summary-disclaimer"
        >
          {block.reconstruction_disclaimer}
        </div>
      )}
    </div>
  )
}
