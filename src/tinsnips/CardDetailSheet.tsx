import React, { useState } from 'react'
import { getCardDestination, isCardApprovalEligible } from './adapter'
import type { CardReviewState, FindingState, ReviewPacket } from './types'

interface CardDetailSheetProps {
  packet: ReviewPacket
  cardState: CardReviewState | undefined
  isSelected: boolean
  onClose: () => void
  onToggleSelect: (cardKey: string) => void
  onUndoChoice: (cardKey: string) => void
  onEditFeedback: (cardKey: string, nextText: string) => void
  onOpenInTinSnips?: (cardKey: string) => void
  onSimulateEvidence?: (cardKey: string, outcome: 'answered' | 'blocked') => void
}

function findingBadgeClass(state: FindingState): string {
  switch (state) {
    case 'pass':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
    case 'fail':
    case 'missing':
    case 'inaccessible':
      return 'bg-rose-500/15 text-rose-300 border-rose-500/40'
    case 'stale':
    case 'blocked':
    case 'substitute':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/40'
    default:
      return 'bg-slate-700/40 text-ink-mid border-slate-600'
  }
}

export const CardDetailSheet: React.FC<CardDetailSheetProps> = ({
  packet,
  cardState,
  isSelected,
  onClose,
  onToggleSelect,
  onUndoChoice,
  onEditFeedback,
  onOpenInTinSnips,
  onSimulateEvidence,
}) => {
  const eligible = isCardApprovalEligible(packet, cardState)
  const dest = getCardDestination(packet)
  const choice = cardState?.choice
  const evReq = cardState?.evidence_request

  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(
    choice?.kind === 'more_evidence'
      ? choice.request_text
      : choice?.kind === 'request_changes'
        ? choice.reason
        : '',
  )

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`Proof details for ${packet.card_key}`}
      data-testid="card-detail-sheet"
    >
      <div className="flex max-h-[92dvh] w-full max-w-[460px] flex-col rounded-t-2xl border-t border-slate-700 bg-surface-panel shadow-xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 px-4 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="tinsnips-mono text-sm font-bold text-primary">
                {packet.card_key}
              </span>
              {packet.group_title && (
                <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-ink-mid">
                  {packet.group_title}
                </span>
              )}
              {packet.build.replaced_revision && (
                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                  Build replaced ({packet.build.replaced_revision} → {packet.build.revision})
                </span>
              )}
            </div>
            <h2 className="mt-1 text-base font-semibold leading-snug text-ink-high">
              {packet.card_title}
            </h2>
            <p className="mt-0.5 text-xs text-ink-mid">
              Owner: {packet.owner_name} · Build {packet.build.revision} · Dest: {dest}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] shrink-0 rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
            data-testid="detail-close-btn"
          >
            Close
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
          {/* Current Staged Choice + Undo / Edit */}
          {choice && (
            <div className="rounded-xl border border-primary/40 bg-primary/10 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-primary">
                  Staged choice: {choice.kind.replace('_', ' ')}
                </span>
                <button
                  type="button"
                  onClick={() => onUndoChoice(packet.card_key)}
                  className="min-h-[44px] rounded-lg border border-slate-600 bg-surface-panel px-3 text-xs font-semibold text-ink-high"
                  data-testid="detail-undo-btn"
                >
                  Undo
                </button>
              </div>
              {(choice.kind === 'more_evidence' || choice.kind === 'request_changes') && (
                <div>
                  {!editing ? (
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-xs text-ink-high">
                        {choice.kind === 'more_evidence' ? choice.request_text : choice.reason}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setDraftText(
                            choice.kind === 'more_evidence' ? choice.request_text : choice.reason,
                          )
                          setEditing(true)
                        }}
                        className="min-h-[44px] shrink-0 rounded-lg border border-slate-600 bg-surface-panel px-2.5 text-xs font-semibold text-ink-high"
                        data-testid="detail-edit-feedback-btn"
                      >
                        Edit
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <textarea
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        rows={3}
                        className="w-full rounded-lg border border-slate-600 bg-surface-base p-2 text-sm text-ink-high"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => setEditing(false)}
                          className="min-h-[44px] flex-1 rounded-lg border border-slate-700 bg-surface-raised text-xs font-semibold text-ink-mid"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={!draftText.trim()}
                          onClick={() => {
                            onEditFeedback(packet.card_key, draftText.trim())
                            setEditing(false)
                          }}
                          className="min-h-[44px] flex-1 rounded-lg bg-primary px-3 text-xs font-bold text-black disabled:opacity-40"
                        >
                          Save feedback
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Open Evidence Request Simulation Controls */}
          {evReq && evReq.state === 'open' && (
            <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 space-y-2">
              <p className="text-xs font-semibold text-sky-300">
                Waiting on Inspector for more evidence:
              </p>
              <p className="text-xs text-ink-high">&ldquo;{evReq.text}&rdquo;</p>
              {onSimulateEvidence && (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => onSimulateEvidence(packet.card_key, 'answered')}
                    className="min-h-[44px] rounded-lg border border-emerald-500/50 bg-emerald-500/15 px-2 text-xs font-semibold text-emerald-200"
                  >
                    Sample: Return w/ proof
                  </button>
                  <button
                    type="button"
                    onClick={() => onSimulateEvidence(packet.card_key, 'blocked')}
                    className="min-h-[44px] rounded-lg border border-rose-500/50 bg-rose-500/15 px-2 text-xs font-semibold text-rose-200"
                  >
                    Sample: Return w/ blocker
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Intent & Remaining Question */}
          <div className="rounded-xl border border-slate-800 bg-surface-raised p-3 space-y-2">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-low">
                Intent
              </div>
              <p className="mt-0.5 text-sm text-ink-high">{packet.recommendation.intent}</p>
            </div>
            {packet.recommendation.remaining_question && (
              <div className="border-t border-slate-800 pt-2">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                  Remaining question
                </div>
                <p className="mt-0.5 text-sm text-amber-100">
                  {packet.recommendation.remaining_question}
                </p>
              </div>
            )}
          </div>

          {/* Original Video / Media Preview if attached */}
          {packet.snip && (
            <div className="rounded-xl border border-slate-800 bg-surface-raised p-3 space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-low">
                Original clip ({packet.snip.duration_s}s)
              </div>
              <video
                src={packet.snip.media_url}
                poster={packet.snip.poster_url}
                controls
                muted
                playsInline
                className="w-full max-h-56 rounded-lg bg-surface-base object-contain"
              />
            </div>
          )}

          {/* Plan Criteria & Independent Findings */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-low">
              Criteria &amp; Independent Findings
            </h3>
            {packet.plan.map((crit) => {
              const finding = packet.findings.find((f) => f.criterion_id === crit.criterion_id)
              return (
                <div
                  key={crit.criterion_id}
                  className="rounded-xl border border-slate-800 bg-surface-raised p-3 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="tinsnips-mono text-xs font-bold text-ink-high">
                      {crit.criterion_id}
                    </span>
                    {finding && (
                      <div className="flex items-center gap-1.5">
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-ink-mid">
                          {finding.basis}
                        </span>
                        <span
                          className={`rounded border px-2 py-0.5 text-[10px] font-bold uppercase ${findingBadgeClass(
                            finding.state,
                          )}`}
                        >
                          {finding.state}
                        </span>
                      </div>
                    )}
                  </div>
                  <p className="text-xs text-ink-high">{crit.outcome.expect}</p>
                  <p className="text-[11px] text-ink-mid">
                    Given: {crit.outcome.given} · Method: {crit.method}
                  </p>
                  {finding && <p className="text-xs text-amber-200/90">{finding.note}</p>}
                </div>
              )
            })}
          </div>

          {/* Evidence Items */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-low">
              Evidence Packet ({packet.evidence.length})
            </h3>
            {packet.evidence.length === 0 ? (
              <p className="rounded-xl border border-slate-800 bg-surface-raised p-3 text-xs text-ink-mid">
                No evidence items attached yet.
              </p>
            ) : (
              packet.evidence.map((ev) => (
                <div
                  key={ev.evidence_id}
                  className="rounded-xl border border-slate-800 bg-surface-raised p-3 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="tinsnips-mono font-semibold text-ink-high">
                      {ev.evidence_id} ({ev.source.kind})
                    </span>
                    <span className="text-ink-low">{ev.build_revision}</span>
                  </div>
                  <p className="text-ink-mid">
                    Env: {ev.environment} · Reported by: {ev.reported_by}
                  </p>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="tinsnips-safe-bottom flex items-center gap-2 border-t border-slate-800 px-4 pt-3">
          {onOpenInTinSnips && packet.snip && (
            <button
              type="button"
              onClick={() => {
                onClose()
                onOpenInTinSnips(packet.card_key)
              }}
              className="min-h-[44px] flex-1 rounded-xl border border-slate-600 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
            >
              Open in TinSnips
            </button>
          )}
          {eligible && (
            <button
              type="button"
              onClick={() => onToggleSelect(packet.card_key)}
              className={`min-h-[44px] flex-1 rounded-xl px-3 text-xs font-bold ${
                isSelected
                  ? 'border border-rose-500/50 bg-rose-500/15 text-rose-200'
                  : 'bg-primary text-black'
              }`}
              data-testid="detail-toggle-select-btn"
            >
              {isSelected ? 'Remove from batch' : `Select for ${dest}`}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
