import React, { useEffect, useState } from 'react'
import type { ReviewPacket } from './types'

type SkipSubMode = 'menu' | 'more_evidence' | 'request_changes'

interface SkipSheetProps {
  packet: ReviewPacket
  savedPositionS: number
  initialMode?: SkipSubMode
  initialText?: string
  onCancel: () => void
  onChooseLater: () => void
  onConfirmMoreEvidence: (requestText: string, prefilledFrom: string | null) => void
  onConfirmRequestChanges: (reason: string) => void
}

export function getInspectorGapText(packet: ReviewPacket): string | null {
  if (packet.recommendation.blockers.length > 0) {
    return packet.recommendation.blockers[0] ?? null
  }
  const unmet = packet.findings.find((f) => f.state !== 'pass')
  if (unmet?.note) return unmet.note
  return packet.recommendation.remaining_question
}

export const SkipSheet: React.FC<SkipSheetProps> = ({
  packet,
  savedPositionS,
  initialMode = 'menu',
  initialText,
  onCancel,
  onChooseLater,
  onConfirmMoreEvidence,
  onConfirmRequestChanges,
}) => {
  const inspectorGap = getInspectorGapText(packet)
  const [mode, setMode] = useState<SkipSubMode>(initialMode)
  const [evidenceText, setEvidenceText] = useState<string>(
    initialMode === 'more_evidence' ? (initialText ?? inspectorGap ?? '') : (inspectorGap ?? ''),
  )
  const [usedPrefill, setUsedPrefill] = useState<boolean>(Boolean(inspectorGap))
  const [changesReason, setChangesReason] = useState<string>(
    initialMode === 'request_changes' ? (initialText ?? '') : '',
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`What should happen to ${packet.card_key}?`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
      data-testid="skip-sheet"
    >
      <div className="tinsnips-safe-bottom flex max-h-[92dvh] w-full max-w-[460px] flex-col overflow-y-auto rounded-t-2xl border-t border-slate-700 bg-surface-panel p-4 shadow-xl space-y-3">
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-ink-high" data-testid="skip-sheet-title">
              What should happen to {packet.card_key}?
            </h2>
            <p className="mt-0.5 text-xs text-ink-mid">
              Playback paused at {Math.floor(savedPositionS)}s · Choose an action or cancel to
              resume.
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[44px] shrink-0 rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
            data-testid="skip-cancel-btn"
          >
            Cancel
          </button>
        </div>

        {/* Three actions with NO default */}
        {mode === 'menu' && (
          <div className="space-y-2 pt-1">
            <button
              type="button"
              onClick={onChooseLater}
              className="flex min-h-[52px] w-full flex-col items-start justify-center rounded-xl border border-slate-700 bg-surface-raised px-4 py-2.5 text-left active:bg-surface-hover"
              data-testid="skip-later-btn"
            >
              <span className="text-sm font-bold text-ink-high">Later</span>
              <span className="text-xs text-ink-mid">
                One tap — keep pending and resume at this position later.
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMode('more_evidence')
                if (!evidenceText && inspectorGap) {
                  setEvidenceText(inspectorGap)
                  setUsedPrefill(true)
                }
              }}
              className="flex min-h-[52px] w-full flex-col items-start justify-center rounded-xl border border-sky-500/40 bg-sky-500/10 px-4 py-2.5 text-left active:bg-sky-500/20"
              data-testid="skip-more-evidence-btn"
            >
              <span className="text-sm font-bold text-sky-200">Get more evidence</span>
              <span className="text-xs text-sky-200/80">
                Say what is missing by typing or phone keyboard dictation. Review stays open.
              </span>
            </button>

            <button
              type="button"
              onClick={() => setMode('request_changes')}
              className="flex min-h-[52px] w-full flex-col items-start justify-center rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-left active:bg-rose-500/20"
              data-testid="skip-request-changes-btn"
            >
              <span className="text-sm font-bold text-rose-200">Request changes</span>
              <span className="text-xs text-rose-200/80">
                Stage a return to {packet.owner_name} with a reason. Never mixed into approval.
              </span>
            </button>
          </div>
        )}

        {/* Get More Evidence Form */}
        {mode === 'more_evidence' && (
          <div className="space-y-3 pt-1" data-testid="more-evidence-form">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="tinsnips-evidence-input"
                className="text-xs font-semibold text-sky-200"
              >
                What evidence is missing?
              </label>
              <div className="flex items-center gap-1.5">
                {inspectorGap && (
                  <button
                    type="button"
                    onClick={() => {
                      setEvidenceText(inspectorGap)
                      setUsedPrefill(true)
                    }}
                    className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-2.5 text-[11px] font-semibold text-sky-300"
                  >
                    Use Inspector&apos;s gap
                  </button>
                )}
                {evidenceText && (
                  <button
                    type="button"
                    onClick={() => {
                      setEvidenceText('')
                      setUsedPrefill(false)
                    }}
                    className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-2.5 text-[11px] font-semibold text-ink-mid"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
            <textarea
              id="tinsnips-evidence-input"
              value={evidenceText}
              onChange={(e) => setEvidenceText(e.target.value)}
              rows={3}
              placeholder="Type or use your phone keyboard mic to describe what is missing..."
              className="w-full rounded-xl border border-slate-600 bg-surface-base p-3 text-sm text-ink-high placeholder:text-ink-low focus:border-primary focus:outline-none"
              data-testid="more-evidence-textarea"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setMode('menu')}
                className="min-h-[48px] flex-1 rounded-xl border border-slate-700 bg-surface-raised text-xs font-semibold text-ink-high"
              >
                Back
              </button>
              <button
                type="button"
                disabled={!evidenceText.trim()}
                onClick={() =>
                  onConfirmMoreEvidence(evidenceText.trim(), usedPrefill ? inspectorGap : null)
                }
                className="min-h-[48px] flex-[2] rounded-xl bg-sky-400 px-3 text-sm font-bold text-black disabled:opacity-40"
                data-testid="confirm-more-evidence-btn"
              >
                Confirm evidence request
              </button>
            </div>
          </div>
        )}

        {/* Request Changes Form */}
        {mode === 'request_changes' && (
          <div className="space-y-3 pt-1" data-testid="request-changes-form">
            <label
              htmlFor="tinsnips-changes-input"
              className="block text-xs font-semibold text-rose-200"
            >
              Reason to return {packet.card_key} to {packet.owner_name} (required)
            </label>
            <textarea
              id="tinsnips-changes-input"
              value={changesReason}
              onChange={(e) => setChangesReason(e.target.value)}
              rows={3}
              placeholder="Explain what needs to change (type or use keyboard mic)..."
              className="w-full rounded-xl border border-slate-600 bg-surface-base p-3 text-sm text-ink-high placeholder:text-ink-low focus:border-rose-400 focus:outline-none"
              data-testid="request-changes-textarea"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setMode('menu')}
                className="min-h-[48px] flex-1 rounded-xl border border-slate-700 bg-surface-raised text-xs font-semibold text-ink-high"
              >
                Back
              </button>
              <button
                type="button"
                disabled={!changesReason.trim()}
                onClick={() => onConfirmRequestChanges(changesReason.trim())}
                className="min-h-[48px] flex-[2] rounded-xl bg-rose-400 px-3 text-sm font-bold text-black disabled:opacity-40"
                data-testid="confirm-request-changes-btn"
              >
                Stage return to {packet.owner_name}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
