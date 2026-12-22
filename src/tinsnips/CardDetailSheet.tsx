import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getCardDestination, isCardApprovalEligible } from './adapter'
import { resolvePacketOverlay } from './contextBuilder'
import {
  formatHierarchyBreadcrumb,
  type ContextLink,
  type PacketPresentationOverlay,
} from './presentation'
import type { CardReviewState, FindingState, ReviewFinding, ReviewPacket } from './types'

interface CardDetailSheetProps {
  packet: ReviewPacket
  overlay?: PacketPresentationOverlay
  cardState: CardReviewState | undefined
  isSelected: boolean
  initialSection?: 'context' | 'checks'
  focusedCriterionId?: string | null
  openedFromFeed?: boolean
  isSample?: boolean
  onClose: () => void
  onToggleSelect: (cardKey: string) => void
  onUndoChoice: (cardKey: string) => void
  onEditFeedback: (cardKey: string, nextText: string) => void
  onOpenInTinSnips?: (cardKey: string) => void
  onSimulateEvidence?: (cardKey: string, outcome: 'answered' | 'blocked') => void
  onMarkRevisionReviewed?: (cardKey: string) => void
  onSimulateRevisionChange?: (cardKey: string) => void
}

function checkStatusMeta(
  finding: ReviewFinding | undefined,
  customLabel?: string | null,
): { label: string; cls: string } {
  if (customLabel) {
    const isWarn = /no saved|not tested|untested|missing|gap/i.test(customLabel)
    return {
      label: customLabel,
      cls: isWarn
        ? 'bg-[#352c20] text-[#ffcd85] border border-[#5b482c]'
        : 'bg-[#163330] text-[#8ce3cd] border border-[#2a5c55]',
    }
  }
  if (!finding) {
    return {
      label: 'Not tested',
      cls: 'bg-[#352c20] text-[#ffcd85] border border-[#5b482c]',
    }
  }
  switch (finding.state as FindingState) {
    case 'pass':
      return {
        label: finding.basis === 'independent' ? 'Verified pass' : 'Reported pass',
        cls: 'bg-[#163330] text-[#8ce3cd] border border-[#2a5c55]',
      }
    case 'missing':
      return {
        label: 'Not tested',
        cls: 'bg-[#352c20] text-[#ffcd85] border border-[#5b482c]',
      }
    case 'unknown':
      return {
        label: 'Unknown',
        cls: 'bg-[#352c20] text-[#ffcd85] border border-[#5b482c]',
      }
    case 'stale':
    case 'blocked':
    case 'substitute':
    case 'waived':
      return {
        label: finding.state.toUpperCase(),
        cls: 'bg-[#352c20] text-[#ffcd85] border border-[#5b482c]',
      }
    case 'fail':
    case 'inaccessible':
      return {
        label: finding.state.toUpperCase(),
        cls: 'bg-rose-500/20 text-rose-200 border border-rose-500/40',
      }
    default:
      return {
        label: String(finding.state),
        cls: 'bg-slate-700/40 text-ink-mid border border-slate-600',
      }
  }
}

function isSafeDisplayUrl(url: string | null | undefined): url is string {
  if (!url) return false
  const trimmed = url.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('./') || trimmed.startsWith('/')) return true
  return /^https?:\/\//i.test(trimmed)
}

function isVideoAsset(url: string): boolean {
  return /\.(mp4|webm|mov)(\?|$)/i.test(url)
}

const LinkOrReason: React.FC<{ link: ContextLink }> = ({ link }) => {
  if (isSafeDisplayUrl(link.url)) {
    return (
      <a
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-[36px] items-center text-sm font-medium text-[#61e3db] hover:underline"
      >
        {link.label} ↗︎
      </a>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-[#a8b7c6]">
      <span className="font-semibold text-[#d1dce6]">{link.label}:</span>
      <span>{link.unavailable_reason ?? 'Direct link unavailable in offline sample.'}</span>
    </span>
  )
}

const CitedMediaPreview: React.FC<{ url: string; citedTimeS: number | null; title: string }> = ({
  url,
  citedTimeS,
  title,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  if (!isSafeDisplayUrl(url)) return null

  if (!isVideoAsset(url)) {
    return (
      <div className="mt-2 overflow-hidden rounded-lg border border-[#293844] bg-[#090f15] p-2">
        <img
          src={url}
          alt={title}
          className="mx-auto max-h-56 w-full rounded object-contain"
        />
      </div>
    )
  }

  return (
    <div className="mt-2 overflow-hidden rounded-lg border border-[#293844] bg-[#090f15] p-2 space-y-1">
      {citedTimeS !== null && citedTimeS > 0 && (
        <div className="ts-rev-caps text-[10px]">
          Original media · cued at {Math.floor(citedTimeS)}s
        </div>
      )}
      <video
        ref={videoRef}
        src={url}
        controls
        muted
        playsInline
        preload="metadata"
        onLoadedMetadata={() => {
          const vid = videoRef.current
          if (vid && citedTimeS !== null && citedTimeS > 0) {
            try {
              vid.currentTime = Math.min(citedTimeS, Math.max(0, (vid.duration || citedTimeS) - 0.1))
            } catch {
              // Ignore seek errors before ready
            }
          }
        }}
        className="max-h-56 w-full rounded bg-black object-contain"
      />
    </div>
  )
}

export const CardDetailSheet: React.FC<CardDetailSheetProps> = ({
  packet,
  overlay: propOverlay,
  cardState,
  isSelected,
  initialSection = 'context',
  focusedCriterionId = null,
  openedFromFeed = false,
  isSample = true,
  onClose,
  onToggleSelect,
  onUndoChoice,
  onEditFeedback,
  onOpenInTinSnips,
  onSimulateEvidence,
  onMarkRevisionReviewed,
  onSimulateRevisionChange,
}) => {
  const overlay = useMemo(
    () => propOverlay ?? resolvePacketOverlay(packet),
    [propOverlay, packet],
  )
  const ctx = overlay.context

  const eligible = isCardApprovalEligible(packet, cardState)
  const dest = getCardDestination(packet)
  const choice = cardState?.choice
  const evReq = cardState?.evidence_request
  const revPending = cardState?.revision_review_required ?? null

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const contextTopRef = useRef<HTMLDivElement | null>(null)
  const checksSectionRef = useRef<HTMLDivElement | null>(null)
  const checkRefs = useRef<Record<string, HTMLDetailsElement | null>>({})

  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(
    choice?.kind === 'more_evidence'
      ? choice.request_text
      : choice?.kind === 'request_changes'
        ? choice.reason
        : '',
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return

    const positionView = () => {
      if (initialSection === 'checks') {
        const targetEl =
          (focusedCriterionId && checkRefs.current[focusedCriterionId]) || checksSectionRef.current
        if (!targetEl) return
        const containerRect = container.getBoundingClientRect()
        const targetRect = targetEl.getBoundingClientRect()
        const rectDelta = targetRect.top - containerRect.top
        const targetTop =
          rectDelta !== 0
            ? Math.max(0, container.scrollTop + rectDelta - 12)
            : Math.max(0, targetEl.offsetTop - container.offsetTop - 12)
        container.scrollTop = targetTop
        if (typeof container.scrollTo === 'function') {
          container.scrollTo({ top: targetTop, behavior: 'auto' })
        }
        if (typeof targetEl.focus === 'function') {
          targetEl.focus({ preventScroll: true })
        }
      } else {
        container.scrollTop = 0
        if (typeof container.scrollTo === 'function') {
          container.scrollTo({ top: 0, behavior: 'auto' })
        }
      }
    }

    positionView()
    const rafId = requestAnimationFrame(positionView)
    return () => cancelAnimationFrame(rafId)
  }, [initialSection, focusedCriterionId, packet.card_key])

  const jumpToContext = () => {
    const container = scrollContainerRef.current
    if (container) {
      container.scrollTop = 0
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: 0, behavior: 'auto' })
      }
    } else {
      contextTopRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
    }
  }

  const jumpToChecks = () => {
    const container = scrollContainerRef.current
    const targetEl = checksSectionRef.current
    if (container && targetEl) {
      const containerRect = container.getBoundingClientRect()
      const targetRect = targetEl.getBoundingClientRect()
      const rectDelta = targetRect.top - containerRect.top
      const targetTop =
        rectDelta !== 0
          ? Math.max(0, container.scrollTop + rectDelta - 12)
          : Math.max(0, targetEl.offsetTop - container.offsetTop - 12)
      container.scrollTop = targetTop
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: targetTop, behavior: 'auto' })
      }
    } else {
      checksSectionRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
    }
  }

  const parentSummary = formatHierarchyBreadcrumb(ctx.initiative, ctx.epic)
  const isRealCard = Boolean(packet.is_real_footage || ctx.is_real_footage_simulated_review)

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-[#090f15] ts-rev-shell"
      role="dialog"
      aria-modal="true"
      aria-label={`${initialSection === 'checks' ? 'Evidence' : 'Details'} for ${packet.card_key}`}
      data-testid="card-detail-sheet"
    >
      {/* Single-row Sticky Header keeping logo, card key, and one Return/Close button */}
      <header className="shrink-0 border-b border-[#293844] bg-[#090f15]/95 backdrop-blur px-3.5 py-2">
        <div className="mx-auto flex max-w-[960px] flex-nowrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <strong className="flex shrink-0 items-center text-[15px] tracking-tight text-[#f3f7fb]">
              <i className="ts-rev-brand-mark" aria-hidden="true" />
              TinSnips
              <small className="hidden sm:inline ml-1.5 text-[13px] font-normal text-[#a8b7c6]">
                / {initialSection === 'checks' ? 'Evidence' : 'Details'}
              </small>
            </strong>
            <span
              className="tinsnips-mono shrink-0 rounded border border-[#293844] bg-[#111b24] px-2 py-0.5 text-xs font-bold text-[#61e3db]"
              data-testid="detail-card-key"
            >
              {packet.card_key}
            </span>
            {isRealCard && (
              <span
                className="hidden sm:inline-block truncate rounded border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 text-[11px] font-semibold text-[#ffcd85]"
                data-testid="detail-real-footage-badge"
              >
                Real footage, simulated review
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] shrink-0 whitespace-nowrap rounded-lg border border-[#33716f] bg-[#143437] px-3 text-xs font-semibold text-[#61e3db]"
            data-testid="detail-close-btn"
          >
            {openedFromFeed ? '← Return to clip' : 'Close'}
          </button>
        </div>
      </header>

      {/* Scrollable Body matching TinSnips-Review.html layout & reading order */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-y-auto"
        data-testid="detail-scroll-container"
      >
        <div className="ts-rev-container">
          <div ref={contextTopRef} />

          {/* Revision changed alert if packet updated while open */}
          {revPending && (
            <div
              className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/50 bg-[#352c20] px-3.5 py-2.5 text-xs text-[#ffcd85]"
              data-testid="detail-revision-warning"
            >
              <div>
                <strong>Revision changed ({revPending.previous_version} → {revPending.current_version}).</strong>{' '}
                Review the updated checks and clip before approving or shipping.
              </div>
              {onMarkRevisionReviewed && (
                <button
                  type="button"
                  onClick={() => onMarkRevisionReviewed(packet.card_key)}
                  className="min-h-[44px] rounded-lg bg-[#ffcd85] px-3 text-xs font-bold text-black"
                  data-testid="mark-revision-reviewed-btn"
                >
                  Mark updated proof reviewed
                </button>
              )}
            </div>
          )}

          {/* 1. Related work breadcrumb */}
          <div className="mt-4 flex flex-wrap items-center gap-2 text-[13px] text-[#d1dce6]">
            <span className="ts-rev-caps">Related work</span>
            <span>{ctx.area}</span>
            <span className="text-[#59717d]">›</span>
            {isSafeDisplayUrl(ctx.work_item.url) ? (
              <a
                href={ctx.work_item.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[#61e3db] hover:underline"
              >
                {ctx.work_item.label} ↗︎
              </a>
            ) : (
              <span className="text-[#61e3db]">{ctx.work_item.label}</span>
            )}
          </div>

          {/* 2. Card identity & status line */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="ts-rev-caps flex flex-wrap items-center gap-2">
              {isSafeDisplayUrl(ctx.card_url) ? (
                <a
                  href={ctx.card_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[#61e3db] hover:underline"
                >
                  {packet.card_key} ↗︎
                </a>
              ) : (
                <span className="text-[#61e3db]">{packet.card_key}</span>
              )}
              <span>·</span>
              <span>{ctx.status_label}</span>
              <span>·</span>
              <span>Build {packet.build.revision}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {isRealCard && (
                <span className="rounded border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 text-[11px] font-semibold text-[#ffcd85]">
                  Real footage, simulated review
                </span>
              )}
              {packet.build.replaced_revision && (
                <span className="rounded border border-[#5b482c] bg-[#352c20] px-2 py-0.5 text-[11px] font-semibold text-[#ffcd85]">
                  Build replaced ({packet.build.replaced_revision} → {packet.build.revision})
                </span>
              )}
            </div>
          </div>

          {/* 3. Title & broader objective (mission) */}
          <h1 className="mt-2 mb-3 text-[clamp(24px,3.5vw,34px)] font-bold leading-[1.16] tracking-[-0.025em] text-[#f3f7fb]">
            {packet.card_title}
          </h1>
          <p className="text-[15px] leading-relaxed text-[#d1dce6]" data-testid="detail-broader-objective">
            {ctx.broader_objective}
          </p>

          {/* 4. Compact parent line (matches TinSnips-Review.html) */}
          <p
            className="mt-2.5 mb-3.5 text-[13px] text-[#a8b7c6]"
            data-testid="detail-parent-summary-line"
          >
            Initiative &amp; epic · {parentSummary}
          </p>

          {/* 5. Story + Outcome + Gap Card */}
          <article className="ts-rev-article">
            <div className="ts-rev-story">
              <div>
                <h2 className="mb-1.5 text-[17px] font-bold tracking-tight text-[#f3f7fb]">
                  What was wrong?
                </h2>
                <p className="text-[14px] leading-relaxed text-[#d1dce6]">{ctx.problem}</p>
              </div>
              <div>
                <h2 className="mb-1.5 text-[17px] font-bold tracking-tight text-[#f3f7fb]">
                  Original design intent
                </h2>
                <p
                  className="text-[14px] leading-relaxed text-[#d1dce6]"
                  data-testid="detail-original-intent"
                >
                  {ctx.original_design_intent}
                </p>
                {ctx.amendments.length > 0 && (
                  <div
                    className="mt-3 rounded-lg border border-[#293844] bg-[#090f15]/70 p-2.5 space-y-1.5"
                    data-testid="detail-amendments"
                  >
                    <div className="ts-rev-caps text-[10px] text-[#61e3db]">
                      Amendments ({ctx.amendments.length}) — original intent preserved above
                    </div>
                    {ctx.amendments.map((am) => (
                      <div key={am.amendment_id} className="text-xs text-[#d1dce6] space-y-0.5">
                        <div className="font-semibold text-[#f3f7fb]">
                          {am.date} · {am.author} ({am.approval_source})
                        </div>
                        <p>{am.summary}</p>
                        <p className="text-[#a8b7c6]">
                          Reason: {am.reason} · Criteria: {am.criteria_affected.join(', ')}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="ts-rev-outcome">
              <div className="mb-1.5 flex items-baseline justify-between gap-3">
                <h2 className="shrink-0 whitespace-nowrap text-[17px] font-bold tracking-tight text-[#61e3db]">
                  What we saw
                </h2>
                <span className="ts-rev-caps text-right leading-tight">{ctx.basis_summary}</span>
              </div>
              <p className="text-[14px] leading-relaxed text-[#edf9f9]">
                {ctx.takeaway_observed}
              </p>
              {ctx.takeaway_primary_links.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
                  {ctx.takeaway_primary_links.map((lk, i) => (
                    <LinkOrReason key={`${lk.label}-${i}`} link={lk} />
                  ))}
                </div>
              )}
            </div>

            <div className="ts-rev-gap">
              <h2 className="mb-1.5 text-[17px] font-bold tracking-tight text-[#ffcd85]">
                What still needs checking?
              </h2>
              <p className="text-[14px] leading-relaxed text-[#f1e3cc]">
                {ctx.unresolved_summary}
              </p>
            </div>
          </article>

          {/* Closed Background & Related Work row directly below What still needs checking */}
          <details
            className="ts-rev-details mt-4"
            data-testid="detail-background-related"
          >
            <summary>
              <strong className="flex-1 text-[15px] font-semibold text-[#f3f7fb]">
                Background and related work
              </strong>
              <small className="text-[12px] text-[#a8b7c6]">{parentSummary}</small>
            </summary>
            <div className="px-4 pb-4 pt-2 text-[14px] space-y-3 border-t border-[#293844]/60">
              <div>
                <div className="flex items-center gap-2">
                  <span className="ts-rev-caps text-[10px]">Initiative</span>
                  <span className="rounded bg-[#111b24] px-1.5 py-0.5 text-[10px] uppercase text-[#a8b7c6] border border-[#293844]">
                    {ctx.initiative.state}
                  </span>
                </div>
                <p className="mt-1 text-xs text-[#d1dce6]">
                  {ctx.initiative.state === 'assigned'
                    ? `${ctx.initiative.key} — ${ctx.initiative.title}`
                    : ctx.initiative.note}
                </p>
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="ts-rev-caps text-[10px]">Epic</span>
                  <span className="rounded bg-[#111b24] px-1.5 py-0.5 text-[10px] uppercase text-[#a8b7c6] border border-[#293844]">
                    {ctx.epic.state}
                  </span>
                </div>
                <p className="mt-1 text-xs text-[#d1dce6]">
                  {ctx.epic.state === 'assigned'
                    ? `${ctx.epic.key} — ${ctx.epic.title}`
                    : ctx.epic.note}
                </p>
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="ts-rev-caps text-[10px]">Background</span>
                  {ctx.background_inferred && (
                    <span className="rounded border border-[#5b482c] bg-[#352c20] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#ffcd85]">
                      Inferred{ctx.background_source ? ` · ${ctx.background_source}` : ''}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-[#d1dce6]">{ctx.background}</p>
              </div>
              {ctx.related_work.length > 0 && (
                <div>
                  <div className="ts-rev-caps text-[10px]">Related work (separate from parents)</div>
                  <div className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1.5">
                    {ctx.related_work.map((rel) => {
                      const alreadyNamed =
                        rel.label.toUpperCase().includes(rel.key.toUpperCase()) ||
                        rel.label.toUpperCase().replace(/#/g, '-') === rel.key.toUpperCase()
                      const displayLabel = alreadyNamed ? rel.label : `${rel.key}: ${rel.label}`
                      return (
                        <span key={`${rel.key}-${rel.label}`} className="text-xs text-[#d1dce6]">
                          {isSafeDisplayUrl(rel.url) ? (
                            <a
                              href={rel.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-medium text-[#61e3db] hover:underline"
                            >
                              {displayLabel} ↗︎
                            </a>
                          ) : (
                            <span>
                              {alreadyNamed ? (
                                <strong className="tinsnips-mono text-[#61e3db]">{rel.label}</strong>
                              ) : (
                                <>
                                  <strong className="tinsnips-mono text-[#61e3db]">{rel.key}</strong> ·{' '}
                                  {rel.label}
                                </>
                              )}{' '}
                              <span className="text-[#a8b7c6]">({rel.relationship})</span>
                            </span>
                          )}
                        </span>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          </details>

          {/* Staged choice / Evidence request */}
          {(choice || (evReq && evReq.state === 'open')) && (
            <div className="mt-4 space-y-2.5">
              {choice && (
                <div className="rounded-xl border border-[#33716f] bg-[#10272c] p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ts-rev-caps text-[#61e3db]">
                      Staged choice: {choice.kind.replace('_', ' ')}
                    </span>
                    <button
                      type="button"
                      onClick={() => onUndoChoice(packet.card_key)}
                      className="min-h-[44px] rounded-lg border border-[#293844] bg-[#111b24] px-3 text-xs font-semibold text-[#f3f7fb]"
                      data-testid="detail-undo-btn"
                    >
                      Undo
                    </button>
                  </div>
                  {(choice.kind === 'more_evidence' || choice.kind === 'request_changes') && (
                    <div>
                      {!editing ? (
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-xs text-[#edf9f9]">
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
                            className="min-h-[44px] shrink-0 rounded-lg border border-[#293844] bg-[#111b24] px-2.5 text-xs font-semibold text-[#f3f7fb]"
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
                            className="w-full rounded-lg border border-[#293844] bg-[#090f15] p-2 text-sm text-[#f3f7fb]"
                          />
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => setEditing(false)}
                              className="min-h-[44px] flex-1 rounded-lg border border-[#293844] bg-[#111b24] text-xs font-semibold text-[#a8b7c6]"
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
                              className="min-h-[44px] flex-1 rounded-lg bg-[#61e3db] px-3 text-xs font-bold text-black disabled:opacity-40"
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

              {evReq && evReq.state === 'open' && (
                <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 space-y-2">
                  <p className="text-xs font-semibold text-sky-300">
                    Waiting on Inspector for more evidence:
                  </p>
                  <p className="text-xs text-[#f3f7fb]">&ldquo;{evReq.text}&rdquo;</p>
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
            </div>
          )}

          {/* 6. Expandable Checks Section */}
          <div
            ref={checksSectionRef}
            id="tinsnips-checks-section"
            className="mt-6 mb-3 flex items-baseline justify-between gap-2"
            data-testid="detail-checks-section"
          >
            <h2 className="text-[20px] font-bold tracking-tight text-[#f3f7fb]">
              Checks ({packet.plan.length})
            </h2>
            <small className="text-[13px] text-[#a8b7c6]">
              {[ctx.site_or_env, ctx.date_label].filter(Boolean).join(' · ') ||
                `Build ${packet.build.revision}`}
            </small>
          </div>

          <div>
            {packet.plan.map((crit) => {
              const finding = packet.findings.find((f) => f.criterion_id === crit.criterion_id)
              const detail = ctx.check_details[crit.criterion_id]
              const gapText =
                detail?.gap ??
                (finding && finding.state !== 'pass'
                  ? finding.note
                  : finding?.basis !== 'independent'
                    ? 'Not checked by the Inspector.'
                    : null)
              const badge = checkStatusMeta(finding, detail?.status_label)
              const isFocused = focusedCriterionId === crit.criterion_id

              return (
                <details
                  key={crit.criterion_id}
                  ref={(el) => {
                    checkRefs.current[crit.criterion_id] = el
                  }}
                  tabIndex={-1}
                  open={isFocused || (initialSection === 'checks' && packet.plan.length === 1)}
                  className={`ts-rev-details focus:outline-none ${
                    isFocused ? 'ring-1 ring-[#61e3db]' : ''
                  }`}
                  data-testid={`detail-check-${crit.criterion_id}`}
                >
                  <summary>
                    <strong className="flex-1 text-[14px] font-medium leading-snug text-[#f3f7fb]">
                      <span className="tinsnips-mono mr-2 text-[#61e3db]">
                        {crit.criterion_id}
                      </span>
                      {crit.outcome.expect}
                    </strong>
                    <span className={`shrink-0 rounded-md px-2 py-1 text-[11px] font-semibold ${badge.cls}`}>
                      {badge.label}
                    </span>
                  </summary>
                  <div className="px-4 pb-4 pt-1 text-[14px] space-y-2.5 border-t border-[#293844]/60">
                    <div>
                      <div className="ts-rev-caps text-[10px]">Expected</div>
                      <p className="mt-0.5 text-[#d1dce6]">{crit.outcome.expect}</p>
                      <p className="mt-0.5 text-xs text-[#a8b7c6]">
                        Given: {crit.outcome.given} · Method: {crit.method}
                      </p>
                    </div>

                    <div>
                      <div className="ts-rev-caps text-[10px]">Worker observation</div>
                      <p className="mt-0.5 text-[#d1dce6]">
                        {detail?.worker_observation ?? 'No worker observation recorded.'}
                      </p>
                    </div>

                    <div>
                      <div className="ts-rev-caps text-[10px]">Inspector result</div>
                      <p className="mt-0.5 text-[#d1dce6]">
                        {detail?.inspector_result ??
                          (finding?.basis === 'independent'
                            ? `${finding.state}: ${finding.note}`
                            : 'Not checked by the Inspector')}
                      </p>
                      {finding?.state === 'waived' && finding.waiver && (
                        <p className="mt-1 text-xs text-[#ffcd85]">
                          Waiver ({finding.waiver.source}): {finding.waiver.scope}
                        </p>
                      )}
                    </div>

                    {gapText && (
                      <div className="rounded-lg border border-[#463c2c] bg-[#211f1b] px-3 py-2">
                        <div className="ts-rev-caps text-[10px] text-[#ffcd85]">Gap</div>
                        <p className="mt-0.5 text-xs text-[#f1e3cc]">{gapText}</p>
                      </div>
                    )}

                    <div>
                      <div className="ts-rev-caps text-[10px]">Source</div>
                      <div className="mt-0.5">
                        <LinkOrReason
                          link={{
                            label: detail?.source_label ?? 'Source evidence',
                            url: detail?.source_url ?? null,
                            unavailable_reason:
                              detail?.source_unavailable_reason ??
                              'No external source link attached for this sample check.',
                          }}
                        />
                      </div>
                      {detail?.cited_media_url &&
                        !packet.evidence.some(
                          (ev) =>
                            ev.criterion_ids.includes(crit.criterion_id) &&
                            ev.access === 'inaccessible',
                        ) && (
                          <CitedMediaPreview
                            url={detail.cited_media_url}
                            citedTimeS={detail.cited_time_s ?? null}
                            title={`${packet.card_key} ${crit.criterion_id} cited evidence`}
                          />
                        )}
                    </div>
                  </div>
                </details>
              )
            })}
          </div>

          {/* 7. Sources & History */}
          <details className="ts-rev-details mt-4" data-testid="detail-sources-history">
            <summary>
              <strong className="flex-1 text-[15px] font-semibold text-[#f3f7fb]">
                Sources &amp; history
              </strong>
              <small className="text-[12px] text-[#a8b7c6]">
                {ctx.sources_history.length} {ctx.sources_history.length === 1 ? 'entry' : 'entries'}
              </small>
            </summary>
            <div className="px-4 pb-4 text-[14px]">
              {ctx.sources_history.length === 0 ? (
                <p className="pt-2 text-xs text-[#a8b7c6]">No historical entries recorded.</p>
              ) : (
                ctx.sources_history.map((entry) => (
                  <div
                    key={entry.entry_id}
                    className="border-t border-[#293844] py-2.5 first:pt-2 last:pb-0"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <b className="text-[#f3f7fb]">{entry.title}</b>
                      {entry.superseded && (
                        <span className="rounded border border-[#5b482c] bg-[#352c20] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#ffcd85]">
                          Superseded
                        </span>
                      )}
                      {entry.inferred && (
                        <span className="rounded border border-[#293844] bg-[#111b24] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#a8b7c6]">
                          Inferred
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-[#d1dce6]">{entry.description}</p>
                    {entry.links.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
                        {entry.links.map((lk, idx) => (
                          <LinkOrReason key={`${entry.entry_id}-lk-${idx}`} link={lk} />
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </details>

          <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-[#a8b7c6]">
            <span>
              {isRealCard
                ? 'Real footage, simulated review · Read-only prototype · Nothing here changes a real card.'
                : 'Read-only sample · Invented fixtures · Nothing here changes a real card.'}
            </span>
            {isSample && onSimulateRevisionChange && (
              <button
                type="button"
                onClick={() => onSimulateRevisionChange(packet.card_key)}
                className="min-h-[44px] shrink-0 rounded-lg border border-[#5b482c] bg-[#352c20] px-2.5 text-xs font-semibold text-[#ffcd85]"
                data-testid="simulate-revision-change-btn"
              >
                Sample: Bump revision
              </button>
            )}
          </footer>
        </div>
      </div>

      {/* Footer Action Bar */}
      <div className="tinsnips-safe-bottom shrink-0 border-t border-[#293844] bg-[#101a23] px-4 pt-2.5">
        <div className="mx-auto flex max-w-[960px] items-center gap-2">
          {openedFromFeed ? (
            initialSection === 'checks' ? (
              <button
                type="button"
                onClick={jumpToContext}
                className="min-h-[44px] flex-1 rounded-xl border border-[#293844] bg-[#111b24] px-3 text-xs font-semibold text-[#61e3db]"
                data-testid="detail-jump-context-btn"
              >
                Jump to context ↑
              </button>
            ) : (
              <button
                type="button"
                onClick={jumpToChecks}
                className="min-h-[44px] flex-1 rounded-xl border border-[#293844] bg-[#111b24] px-3 text-xs font-semibold text-[#61e3db]"
                data-testid="detail-jump-checks-btn"
              >
                Checks ↓
              </button>
            )
          ) : (
            onOpenInTinSnips &&
            packet.snip && (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenInTinSnips(packet.card_key)
                }}
                className="min-h-[44px] flex-1 rounded-xl border border-[#293844] bg-[#111b24] px-3 text-xs font-semibold text-[#f3f7fb]"
              >
                Open in TinSnips
              </button>
            )
          )}
          {eligible && !revPending && (
            <button
              type="button"
              onClick={() => onToggleSelect(packet.card_key)}
              className={`min-h-[44px] flex-1 rounded-xl px-3 text-xs font-bold ${
                isSelected
                  ? 'border border-rose-500/50 bg-rose-500/15 text-rose-200'
                  : 'bg-[#61e3db] text-black'
              }`}
              data-testid="detail-toggle-select-btn"
            >
              {isSelected ? 'Remove from batch' : `Select for ${dest}`}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] rounded-xl border border-[#33716f] bg-[#143437] px-4 text-xs font-semibold text-[#61e3db]"
            data-testid="detail-footer-return-btn"
          >
            {openedFromFeed ? 'Return to clip' : 'Done'}
          </button>
        </div>
      </div>
    </div>
  )
}
