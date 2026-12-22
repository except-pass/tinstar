import React from 'react'
import { getCardDestination } from './adapter'
import type { ApprovalRecord, ReturnRecord, ReviewPacket } from './types'

interface BatchConfirmSheetProps {
  selectedPackets: ReviewPacket[]
  hiddenSelectedCount: number
  isSample: boolean
  simulateMixedOutcomes: boolean
  onToggleMixedOutcomes: (enabled: boolean) => void
  onRemoveCard: (cardKey: string) => void
  onCancel: () => void
  onConfirmApprove: () => void
}

export const BatchConfirmSheet: React.FC<BatchConfirmSheetProps> = ({
  selectedPackets,
  hiddenSelectedCount,
  isSample,
  simulateMixedOutcomes,
  onToggleMixedOutcomes,
  onRemoveCard,
  onCancel,
  onConfirmApprove,
}) => {
  const doneCards = selectedPackets.filter((p) => getCardDestination(p) === 'Done')
  const waitingCards = selectedPackets.filter(
    (p) => getCardDestination(p) === 'Waiting for Prod Release',
  )

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Confirm batch approval"
      data-testid="batch-confirm-sheet"
    >
      <div className="flex max-h-[90dvh] w-full max-w-[460px] flex-col rounded-t-2xl border-t border-slate-700 bg-surface-panel shadow-xl">
        <div className="border-b border-slate-800 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-bold text-ink-high">
              Approve selected ({selectedPackets.length})
            </h2>
            <button
              type="button"
              onClick={onCancel}
              className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
              data-testid="batch-cancel-btn"
            >
              Cancel
            </button>
          </div>
          {isSample && (
            <div className="mt-2 space-y-2">
              <p
                className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs font-medium text-amber-200"
                data-testid="batch-simulation-notice"
              >
                Simulation only — confirming runs a sample receipt and will NOT change any real
                card, merge, or release.
              </p>
              {selectedPackets.length >= 2 && (
                <label className="flex min-h-[44px] items-center gap-2.5 rounded-lg border border-slate-700 bg-surface-raised px-3 py-1.5 text-xs text-ink-high cursor-pointer">
                  <input
                    id="tinsnips-mixed-outcomes"
                    name="simulateMixedOutcomes"
                    type="checkbox"
                    checked={simulateMixedOutcomes}
                    onChange={(e) => onToggleMixedOutcomes(e.target.checked)}
                    className="h-4 w-4 accent-cyan-400"
                    data-testid="batch-mixed-toggle"
                  />
                  <span>
                    Sample receipt check: simulate 1 changed-skip and 1 failed item alongside
                    accepted cards
                  </span>
                </label>
              )}
            </div>
          )}
          <div className="mt-2 flex flex-wrap gap-2 text-xs">
            <span className="rounded-md bg-emerald-500/15 px-2.5 py-1 font-semibold text-emerald-300 border border-emerald-500/30">
              {doneCards.length} → Done
            </span>
            <span className="rounded-md bg-sky-500/15 px-2.5 py-1 font-semibold text-sky-300 border border-sky-500/30">
              {waitingCards.length} → Waiting for Prod Release
            </span>
            {hiddenSelectedCount > 0 && (
              <span className="rounded-md bg-amber-500/15 px-2.5 py-1 font-medium text-amber-200 border border-amber-500/30">
                Includes {hiddenSelectedCount} selected before current filter
              </span>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2">
          {selectedPackets.map((pkt) => {
            const dest = getCardDestination(pkt)
            return (
              <div
                key={pkt.card_key}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-surface-raised px-3 py-2"
                data-testid={`batch-item-${pkt.card_key}`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="tinsnips-mono text-xs font-bold text-primary">
                      {pkt.card_key}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        dest === 'Done'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-sky-500/15 text-sky-300'
                      }`}
                    >
                      → {dest}
                    </span>
                  </div>
                  <p className="truncate text-xs text-ink-mid mt-0.5">{pkt.card_title}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onRemoveCard(pkt.card_key)}
                  className="min-h-[44px] shrink-0 rounded-lg border border-slate-700 bg-surface-panel px-2.5 text-xs font-semibold text-rose-300 active:bg-rose-500/15"
                  data-testid={`batch-remove-${pkt.card_key}`}
                >
                  Remove
                </button>
              </div>
            )
          })}
        </div>

        <div className="tinsnips-safe-bottom border-t border-slate-800 px-4 pt-3 flex gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[48px] flex-1 rounded-xl border border-slate-700 bg-surface-raised px-3 text-sm font-semibold text-ink-high"
          >
            Back
          </button>
          <button
            type="button"
            disabled={selectedPackets.length === 0}
            onClick={onConfirmApprove}
            className="min-h-[48px] flex-[2] rounded-xl bg-emerald-400 px-4 text-sm font-bold text-black disabled:opacity-40 active:bg-emerald-300"
            data-testid="batch-confirm-btn"
          >
            Confirm simulated approval ({selectedPackets.length})
          </button>
        </div>
      </div>
    </div>
  )
}

interface ReturnConfirmSheetProps {
  returnPackets: Array<{ packet: ReviewPacket; reason: string }>
  isSample: boolean
  onCancel: () => void
  onConfirmReturn: () => void
}

export const ReturnConfirmSheet: React.FC<ReturnConfirmSheetProps> = ({
  returnPackets,
  isSample,
  onCancel,
  onConfirmReturn,
}) => {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Confirm return for changes"
      data-testid="return-confirm-sheet"
    >
      <div className="flex max-h-[85dvh] w-full max-w-[460px] flex-col rounded-t-2xl border-t border-slate-700 bg-surface-panel shadow-xl">
        <div className="border-b border-slate-800 px-4 py-3 flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-rose-200">
              Return for changes ({returnPackets.length})
            </h2>
            <p className="text-xs text-ink-mid">
              {isSample
                ? 'Simulation only — separate from batch approval.'
                : 'Returns selected cards to their owners.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
          >
            Cancel
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2">
          {returnPackets.map(({ packet, reason }) => (
            <div
              key={packet.card_key}
              className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 space-y-1"
            >
              <div className="flex items-center justify-between">
                <span className="tinsnips-mono text-xs font-bold text-rose-200">
                  {packet.card_key}
                </span>
                <span className="text-[11px] text-ink-mid">Owner: {packet.owner_name}</span>
              </div>
              <p className="text-xs text-ink-high">{reason}</p>
            </div>
          ))}
        </div>
        <div className="tinsnips-safe-bottom border-t border-slate-800 px-4 pt-3 flex gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[48px] flex-1 rounded-xl border border-slate-700 bg-surface-raised text-sm font-semibold text-ink-high"
          >
            Back
          </button>
          <button
            type="button"
            onClick={onConfirmReturn}
            className="min-h-[48px] flex-[2] rounded-xl bg-rose-400 px-4 text-sm font-bold text-black"
            data-testid="return-confirm-btn"
          >
            Confirm simulated return ({returnPackets.length})
          </button>
        </div>
      </div>
    </div>
  )
}

interface ReceiptSheetProps {
  approval: ApprovalRecord | null
  returnRecord: ReturnRecord | null
  onClose: () => void
}

export const ReceiptSheet: React.FC<ReceiptSheetProps> = ({
  approval,
  returnRecord,
  onClose,
}) => {
  if (!approval && !returnRecord) return null

  const acceptedCount = approval?.items.filter((i) => i.result === 'accepted').length ?? 0
  const skippedCount = approval?.items.filter((i) => i.result === 'skipped').length ?? 0
  const failedCount = approval?.items.filter((i) => i.result === 'failed').length ?? 0

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Simulated outcome receipt"
      data-testid="receipt-sheet"
    >
      <div className="tinsnips-safe-bottom flex max-h-[85dvh] w-full max-w-[460px] flex-col rounded-t-2xl border-t border-emerald-500/40 bg-surface-panel shadow-xl">
        <div className="border-b border-slate-800 px-4 py-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-emerald-300">
                {approval ? 'Simulated approval receipt' : 'Simulated return complete'}
              </h2>
              <p className="text-xs text-amber-200">
                Sample simulation — zero real cards or workflows were modified.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
              data-testid="receipt-close-btn"
            >
              Done
            </button>
          </div>
          {approval && (
            <div className="flex flex-wrap gap-1.5 text-[11px] font-semibold">
              <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-emerald-300">
                {acceptedCount} accepted
              </span>
              {skippedCount > 0 && (
                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-amber-200">
                  {skippedCount} skipped (changed)
                </span>
              )}
              {failedCount > 0 && (
                <span className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-rose-200">
                  {failedCount} failed
                </span>
              )}
            </div>
          )}
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2">
          {approval &&
            approval.items.map((item) => {
              const badgeCls =
                item.result === 'accepted'
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : item.result === 'skipped'
                    ? 'bg-amber-500/15 text-amber-200 border-amber-500/40'
                    : 'bg-rose-500/15 text-rose-200 border-rose-500/40'
              return (
                <div
                  key={item.card_key}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-surface-raised px-3 py-2"
                  data-testid={`receipt-item-${item.card_key}`}
                >
                  <div className="min-w-0">
                    <span className="tinsnips-mono text-xs font-bold text-primary">
                      {item.card_key}
                    </span>
                    <p className="text-xs text-ink-mid">{item.reason}</p>
                  </div>
                  <span
                    className={`shrink-0 rounded border px-2 py-0.5 text-[11px] font-semibold uppercase ${badgeCls}`}
                  >
                    {item.result}
                  </span>
                </div>
              )
            })}
          {returnRecord &&
            returnRecord.items.map((item) => (
              <div
                key={item.card_key}
                className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2"
              >
                <span className="tinsnips-mono text-xs font-bold text-rose-200">
                  {item.card_key}
                </span>
                <p className="text-xs text-ink-high mt-0.5">{item.reason}</p>
              </div>
            ))}
        </div>
      </div>
    </div>
  )
}
