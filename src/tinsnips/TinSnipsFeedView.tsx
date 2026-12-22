import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getCardDestination } from './adapter'
import { ClipPlayer } from './ClipPlayer'
import { resolvePacketOverlay } from './contextBuilder'
import type { PacketPresentationOverlay } from './presentation'
import { SkipSheet } from './SkipSheet'
import type { CardReviewState, OwnerChoice, ReviewPacket } from './types'

interface TinSnipsFeedViewProps {
  packets: ReviewPacket[]
  cardStates: Record<string, CardReviewState>
  presentationOverlays?: Record<string, PacketPresentationOverlay>
  activeKey: string | null
  selectedCount: number
  paused: boolean
  captionsOn: boolean
  activeChapterId: string | null
  restoreNonce?: number
  onPausedChange: (paused: boolean) => void
  onCaptionsChange: (captionsOn: boolean) => void
  onActiveChapterChange: (chapterId: string | null) => void
  onSelectActiveKey: (cardKey: string) => void
  onBackToSummary: () => void
  onOpenBatchConfirm: () => void
  onOpenCardDetail: (
    cardKey: string,
    options?: {
      section?: 'context' | 'checks'
      criterionId?: string | null
      snapshot?: {
        positionS: number
        wasPlaying: boolean
        captionsOn: boolean
        chapterId: string | null
      }
    },
  ) => void
  onUpdatePlaybackPosition: (cardKey: string, positionS: number) => void
  onShipCard: (cardKey: string) => void
  onSkipLater: (cardKey: string, positionS: number) => void
  onSkipMoreEvidence: (cardKey: string, text: string, prefilledFrom: string | null) => void
  onSkipRequestChanges: (cardKey: string, reason: string) => void
  onUndoChoice: (cardKey: string) => void
  onEditFeedback: (cardKey: string, nextText: string) => void
  onSimulateEvidenceOutcome: (cardKey: string, outcome: 'answered' | 'blocked') => void
  onMarkRevisionReviewed?: (cardKey: string) => void
}

function choicePill(packet: ReviewPacket, state: CardReviewState | undefined): {
  label: string
  cls: string
} {
  if (state?.evidence_request?.state === 'open') {
    return {
      label: 'Waiting evidence',
      cls: 'border-sky-500/50 bg-sky-500/15 text-sky-200',
    }
  }
  if (state?.evidence_request?.state === 'answered' && !state.choice) {
    return {
      label: 'New proof',
      cls: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200',
    }
  }
  if (state?.evidence_request?.state === 'blocked' && !state.choice) {
    return {
      label: 'Blocker',
      cls: 'border-rose-500/50 bg-rose-500/15 text-rose-200',
    }
  }
  switch (state?.choice?.kind) {
    case 'ship':
      return {
        label: `Ship → ${state.choice.destination === 'Done' ? 'Done' : 'Prod Wait'}`,
        cls: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300',
      }
    case 'later':
      return {
        label: 'Later',
        cls: 'border-amber-500/50 bg-amber-500/15 text-amber-200',
      }
    case 'more_evidence':
      return {
        label: 'Waiting evidence',
        cls: 'border-sky-500/50 bg-sky-500/15 text-sky-200',
      }
    case 'request_changes':
      return {
        label: 'Return changes',
        cls: 'border-rose-500/50 bg-rose-500/15 text-rose-200',
      }
    default:
      return {
        label: packet.recommendation.eligible ? 'Ready' : 'Pending',
        cls: 'border-slate-700 bg-surface-raised text-ink-mid',
      }
  }
}

export const TinSnipsFeedView: React.FC<TinSnipsFeedViewProps> = ({
  packets,
  cardStates,
  presentationOverlays,
  activeKey,
  selectedCount,
  paused,
  captionsOn,
  activeChapterId,
  restoreNonce = 0,
  onPausedChange,
  onCaptionsChange,
  onActiveChapterChange,
  onSelectActiveKey,
  onBackToSummary,
  onOpenBatchConfirm,
  onOpenCardDetail,
  onUpdatePlaybackPosition,
  onShipCard,
  onSkipLater,
  onSkipMoreEvidence,
  onSkipRequestChanges,
  onUndoChoice,
  onEditFeedback,
  onSimulateEvidenceOutcome,
  onMarkRevisionReviewed,
}) => {
  const feedCards = useMemo(
    () =>
      packets.filter(
        (p) =>
          p.snip !== null &&
          (!p.recommendation.eligible ||
            Boolean(cardStates[p.card_key]?.choice) ||
            Boolean(cardStates[p.card_key]?.evidence_request)),
      ),
    [packets, cardStates],
  )

  const currentPacket = useMemo(
    () => feedCards.find((p) => p.card_key === activeKey) ?? feedCards[0] ?? null,
    [feedCards, activeKey],
  )

  const currentOverlay = useMemo(
    () =>
      currentPacket
        ? resolvePacketOverlay(currentPacket, presentationOverlays)
        : null,
    [currentPacket, presentationOverlays],
  )

  const currentChapterPresentation = useMemo(() => {
    if (!currentOverlay) return null
    if (activeChapterId) {
      const byId = currentOverlay.chapters.find((c) => c.chapter_id === activeChapterId)
      if (byId) return byId
    }
    return currentOverlay.chapters[0] ?? null
  }, [currentOverlay, activeChapterId])

  const [skipOpen, setSkipOpen] = useState(false)
  const [skipSnapshotPosS, setSkipSnapshotPosS] = useState(0)
  const [editSkipMode, setEditSkipMode] = useState<'menu' | 'more_evidence' | 'request_changes'>(
    'menu',
  )
  const [editInitialText, setEditInitialText] = useState<string | undefined>(undefined)

  const [undoBanner, setUndoBanner] = useState<{
    cardKey: string
    message: string
    prevChoice: OwnerChoice | null
  } | null>(null)
  const [verticalHint, setVerticalHint] = useState(false)

  // Swipe gesture state
  const pointerStartRef = useRef<{ x: number; y: number; active: boolean } | null>(null)
  const dragOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const latestPosRef = useRef<number>(0)

  const prevCardKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!currentPacket) return
    latestPosRef.current = cardStates[currentPacket.card_key]?.playback_position_s ?? 0
    if (prevCardKeyRef.current !== null && prevCardKeyRef.current !== currentPacket.card_key) {
      onPausedChange(false)
      onActiveChapterChange(null)
    }
    prevCardKeyRef.current = currentPacket.card_key
    dragOffsetRef.current = { x: 0, y: 0 }
    setDragOffset({ x: 0, y: 0 })
    setVerticalHint(false)
  }, [currentPacket?.card_key])

  const findNextPendingKey = useCallback(
    (excludeKey: string): string | null => {
      const idx = feedCards.findIndex((p) => p.card_key === excludeKey)
      const ordered = [...feedCards.slice(idx + 1), ...feedCards.slice(0, idx)]
      const next = ordered.find((p) => {
        const st = cardStates[p.card_key]
        return !st?.choice && st?.evidence_request?.state !== 'open'
      })
      return next?.card_key ?? null
    },
    [feedCards, cardStates],
  )

  const handlePositionUpdate = useCallback(
    (posS: number) => {
      latestPosRef.current = posS
      if (currentPacket) {
        onUpdatePlaybackPosition(currentPacket.card_key, posS)
      }
    },
    [currentPacket, onUpdatePlaybackPosition],
  )

  const triggerShip = useCallback(() => {
    if (!currentPacket) return
    const key = currentPacket.card_key
    if (cardStates[key]?.revision_review_required) {
      onPausedChange(true)
      onOpenCardDetail(key, {
        section: 'context',
        criterionId: null,
        snapshot: {
          positionS: latestPosRef.current,
          wasPlaying: false,
          captionsOn,
          chapterId: activeChapterId,
        },
      })
      return
    }
    const dest = getCardDestination(currentPacket)
    const prevChoice = cardStates[key]?.choice ?? null
    onShipCard(key)
    setUndoBanner({
      cardKey: key,
      message: `Staged Ship for ${key} → ${dest}`,
      prevChoice,
    })
    const nextKey = findNextPendingKey(key)
    if (nextKey) onSelectActiveKey(nextKey)
  }, [
    currentPacket,
    cardStates,
    onShipCard,
    findNextPendingKey,
    onSelectActiveKey,
    onPausedChange,
    onOpenCardDetail,
    captionsOn,
    activeChapterId,
  ])

  const openSkipSheet = useCallback(
    (mode: 'menu' | 'more_evidence' | 'request_changes' = 'menu', initialText?: string) => {
      if (!currentPacket) return
      const savedPos =
        latestPosRef.current || cardStates[currentPacket.card_key]?.playback_position_s || 0
      onPausedChange(true)
      setSkipSnapshotPosS(savedPos)
      setEditSkipMode(mode)
      setEditInitialText(initialText)
      setSkipOpen(true)
    },
    [currentPacket, cardStates, onPausedChange],
  )

  const handleCancelSkip = () => {
    setSkipOpen(false)
    // Restore exact playback position and keep exact card active with zero changes
    if (currentPacket) {
      onUpdatePlaybackPosition(currentPacket.card_key, skipSnapshotPosS)
    }
    onPausedChange(false)
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (skipOpen) return
    const target = e.target as HTMLElement
    if (target.closest('button, input, textarea, select, a')) return
    // Leave 24px gutters on screen edges so OS back gesture never fights card swipe
    const vw = typeof window !== 'undefined' ? window.innerWidth : 390
    if (e.clientX < 24 || e.clientX > vw - 24) return
    pointerStartRef.current = { x: e.clientX, y: e.clientY, active: true }
    dragOffsetRef.current = { x: 0, y: 0 }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current
    if (!start || !start.active) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      const next = { x: dx, y: 0 }
      dragOffsetRef.current = next
      setDragOffset(next)
    } else if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx) * 1.2) {
      // Elastic vertical feedback only — never advances or skips
      const next = { x: 0, y: Math.max(-18, Math.min(18, dy * 0.16)) }
      dragOffsetRef.current = next
      setDragOffset(next)
    }
  }

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current
    pointerStartRef.current = null
    if (!start) return
    const rawDx = e.clientX - start.x
    const rawDy = e.clientY - start.y
    const dx =
      dragOffsetRef.current.x !== 0
        ? dragOffsetRef.current.x
        : Math.abs(rawDx) > 12 && Math.abs(rawDx) > Math.abs(rawDy) * 1.2
          ? rawDx
          : 0
    const dy =
      dragOffsetRef.current.y !== 0
        ? dragOffsetRef.current.y
        : Math.abs(rawDy) > 14 && Math.abs(rawDy) > Math.abs(rawDx) * 1.2
          ? rawDy * 0.16
          : 0
    dragOffsetRef.current = { x: 0, y: 0 }
    setDragOffset({ x: 0, y: 0 })

    if (dx >= 85) {
      triggerShip()
    } else if (dx <= -85) {
      openSkipSheet('menu')
    } else if (Math.abs(dy) >= 10) {
      setVerticalHint(true)
    }
  }

  if (!currentPacket || !currentPacket.snip) {
    return (
      <div className="mx-auto max-w-[460px] p-4 space-y-4">
        <button
          type="button"
          onClick={onBackToSummary}
          className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high"
        >
          ← Queue summary
        </button>
        <div className="rounded-xl border border-slate-800 bg-surface-panel p-6 text-center text-sm text-ink-mid">
          No exception clips to review.
        </div>
      </div>
    )
  }

  const curState = cardStates[currentPacket.card_key]
  const curChoice = curState?.choice ?? null
  const evReq = curState?.evidence_request ?? null
  const revRequired = curState?.revision_review_required ?? null
  const dest = getCardDestination(currentPacket)
  const pendingCount = feedCards.filter(
    (p) => !cardStates[p.card_key]?.choice && cardStates[p.card_key]?.evidence_request?.state !== 'open',
  ).length

  const swipeHint =
    dragOffset.x > 30
      ? `SHIP → ${dest}`
      : dragOffset.x < -30
        ? '← SKIP'
        : null

  return (
    <div
      className="mx-auto flex h-full min-h-0 w-full max-w-[460px] flex-col px-4 pt-2"
      data-testid="tinsnips-feed-view"
    >
      {/* Top Navigation & Progress Strip (pinned) */}
      <div className="shrink-0 space-y-2 pb-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              onUpdatePlaybackPosition(currentPacket.card_key, latestPosRef.current)
              onBackToSummary()
            }}
            className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-high active:bg-surface-hover"
            data-testid="feed-back-btn"
          >
            ← Queue
          </button>
          <div className="text-center">
            {selectedCount > 0 ? (
              <button
                type="button"
                onClick={onOpenBatchConfirm}
                className="inline-flex min-h-[44px] flex-col items-center justify-center rounded-lg px-2"
              >
                <span className="text-xs font-semibold text-ink-high">
                  TinSnips · {pendingCount} pending
                </span>
                <span className="text-[11px] font-semibold text-emerald-300 underline">
                  {selectedCount} selected for batch
                </span>
              </button>
            ) : (
              <div className="text-xs font-semibold text-ink-high">
                TinSnips · {pendingCount} pending
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              const wasPlaying = !paused
              onPausedChange(true)
              onUpdatePlaybackPosition(currentPacket.card_key, latestPosRef.current)
              onOpenCardDetail(currentPacket.card_key, {
                section: 'context',
                criterionId: null,
                snapshot: {
                  positionS: latestPosRef.current,
                  wasPlaying,
                  captionsOn,
                  chapterId: activeChapterId,
                },
              })
            }}
            className="min-h-[44px] rounded-lg border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-primary"
            data-testid="feed-proof-btn"
          >
            Details
          </button>
        </div>

        {/* Progress Strip — jump to any earlier or later card */}
        <div
          className="tinsnips-no-scrollbar flex items-center gap-1.5 overflow-x-auto"
          role="tablist"
          aria-label="Exception cards progress strip"
          data-testid="progress-strip"
        >
          {feedCards.map((pkt) => {
            const isActive = pkt.card_key === currentPacket.card_key
            const pill = choicePill(pkt, cardStates[pkt.card_key])
            return (
              <button
                key={pkt.card_key}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  onUpdatePlaybackPosition(currentPacket.card_key, latestPosRef.current)
                  setUndoBanner(null)
                  onSelectActiveKey(pkt.card_key)
                }}
                className={`min-h-[44px] shrink-0 rounded-xl border px-2.5 py-1 text-left transition-colors ${
                  isActive
                    ? 'border-primary bg-primary/15 ring-1 ring-primary/60'
                    : 'border-slate-800 bg-surface-panel'
                }`}
                data-testid={`strip-card-${pkt.card_key}`}
              >
                <div className="tinsnips-mono text-[11px] font-bold text-ink-high">
                  {pkt.card_key}
                </div>
                <div className={`mt-0.5 rounded border px-1.5 py-0 text-[10px] font-medium ${pill.cls}`}>
                  {pill.label}
                </div>
              </button>
            )
          })}
        </div>
      </div>

      {/* Scrollable Middle Area (clip + intent + question scroll inside viewport without pushing buttons off-screen) */}
      <div className="tinsnips-no-scrollbar flex-1 min-h-0 overflow-y-auto space-y-2 pb-2">

      {/* Undo Toast */}
      {undoBanner && (
        <div
          className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5"
          data-testid="feed-undo-banner"
        >
          <span className="text-xs font-medium text-emerald-200">{undoBanner.message}</span>
          <button
            type="button"
            onClick={() => {
              onUndoChoice(undoBanner.cardKey)
              onSelectActiveKey(undoBanner.cardKey)
              setUndoBanner(null)
            }}
            className="min-h-[44px] shrink-0 rounded-lg border border-emerald-400/50 bg-surface-panel px-3 text-xs font-bold text-emerald-200"
            data-testid="feed-undo-btn"
          >
            Undo
          </button>
        </div>
      )}

      {/* Vertical Drag Guard Hint */}
      {verticalHint && (
        <div
          className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 text-center text-xs text-amber-200"
          data-testid="vertical-drag-hint"
        >
          Vertical drag does not skip cards — use Ship → or ← Skip below.
        </div>
      )}

      {/* Swipeable TinSnip Card (inset inside px-4 safe gutters) */}
      <div
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        style={
          dragOffset.x !== 0 || dragOffset.y !== 0
            ? {
                transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0) rotate(${dragOffset.x * 0.03}deg)`,
              }
            : { transition: 'transform 180ms ease-out' }
        }
        className="tinsnips-swipe-surface relative rounded-2xl border border-slate-700/80 bg-surface-panel p-2.5 shadow-lg space-y-2"
        data-testid="active-snip-card"
      >
        {/* Swipe Direction Stamp */}
        {swipeHint && (
          <div
            className={`pointer-events-none absolute inset-x-4 top-6 z-20 rounded-xl border-2 py-2 text-center text-sm font-extrabold tracking-wide shadow-lg ${
              dragOffset.x > 0
                ? 'border-emerald-400 bg-emerald-500/90 text-black'
                : 'border-amber-400 bg-amber-400/90 text-black'
            }`}
            data-testid="swipe-stamp"
          >
            {swipeHint}
          </div>
        )}

        {/* Card Identity & Status Badges */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="tinsnips-mono text-sm font-bold text-primary">
              {currentPacket.card_key}
            </span>
            {currentPacket.group_title && (
              <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-ink-mid">
                {currentPacket.group_title}
              </span>
            )}
            {currentPacket.is_real_footage && (
              <span className="rounded border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 text-[11px] font-semibold text-amber-200">
                Real footage, simulated review
              </span>
            )}
            {currentPacket.build.replaced_revision && (
              <span className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
                Build replaced ({currentPacket.build.replaced_revision} → {currentPacket.build.revision})
              </span>
            )}
          </div>
          <span className="rounded bg-surface-raised px-2 py-0.5 text-[11px] text-ink-mid border border-slate-800">
            Ship → {dest}
          </span>
        </div>

        {/* Resume / Evidence Outcome / Staged Choice Banner */}
        {curChoice?.kind === 'later' && (
          <div
            className="flex items-center justify-between rounded-lg border border-amber-400/40 bg-amber-400/10 px-2.5 py-1.5 text-xs text-amber-200"
            data-testid="resumed-later-banner"
          >
            <span>Resumed from Later ({Math.floor(curState?.playback_position_s ?? 0)}s)</span>
            <button
              type="button"
              onClick={() => onUndoChoice(currentPacket.card_key)}
              className="min-h-[44px] px-2 font-semibold underline"
            >
              Clear
            </button>
          </div>
        )}

        {curChoice && curChoice.kind !== 'later' && (
          <div
            className="flex items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1.5 text-xs text-ink-high"
            data-testid="card-staged-banner"
          >
            <div className="min-w-0">
              <span className="font-bold text-primary uppercase">
                Staged: {curChoice.kind.replace('_', ' ')}
              </span>
              {curChoice.kind === 'more_evidence' && (
                <p className="truncate text-ink-mid">{curChoice.request_text}</p>
              )}
              {curChoice.kind === 'request_changes' && (
                <p className="truncate text-ink-mid">{curChoice.reason}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {(curChoice.kind === 'more_evidence' || curChoice.kind === 'request_changes') && (
                <button
                  type="button"
                  onClick={() =>
                    openSkipSheet(
                      curChoice.kind === 'more_evidence' ? 'more_evidence' : 'request_changes',
                      curChoice.kind === 'more_evidence'
                        ? curChoice.request_text
                        : curChoice.reason,
                    )
                  }
                  className="min-h-[44px] rounded border border-slate-600 bg-surface-panel px-2.5 text-xs font-semibold text-ink-high"
                  data-testid="card-edit-feedback-btn"
                >
                  Edit
                </button>
              )}
              <button
                type="button"
                onClick={() => onUndoChoice(currentPacket.card_key)}
                className="min-h-[44px] rounded border border-slate-600 bg-surface-panel px-2.5 text-xs font-semibold text-ink-high"
                data-testid="card-undo-choice-btn"
              >
                Undo
              </button>
            </div>
          </div>
        )}

        {/* Waiting for Inspector Evidence Request + Sample Return Controls */}
        {evReq && evReq.state === 'open' && (
          <div
            className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-2.5 space-y-2"
            data-testid="waiting-evidence-box"
          >
            <div className="text-xs font-semibold text-sky-200">
              Waiting for Inspector: &ldquo;{evReq.text}&rdquo;
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onSimulateEvidenceOutcome(currentPacket.card_key, 'answered')}
                className="min-h-[44px] rounded-lg border border-emerald-500/50 bg-emerald-500/15 px-2 text-xs font-semibold text-emerald-200"
                data-testid="sample-return-proof-btn"
              >
                Sample: Return w/ proof
              </button>
              <button
                type="button"
                onClick={() => onSimulateEvidenceOutcome(currentPacket.card_key, 'blocked')}
                className="min-h-[44px] rounded-lg border border-rose-500/50 bg-rose-500/15 px-2 text-xs font-semibold text-rose-200"
                data-testid="sample-return-blocker-btn"
              >
                Sample: Return w/ blocker
              </button>
            </div>
          </div>
        )}

        {evReq && evReq.state === 'answered' && (
          <div
            className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-200"
            data-testid="evidence-arrived-banner"
          >
            New proof arrived from Inspector — review updated clip and Ship or Skip.
          </div>
        )}

        {evReq && evReq.state === 'blocked' && (
          <div
            className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-xs font-semibold text-rose-200"
            data-testid="evidence-blocked-banner"
          >
            Blocker reported: {evReq.result.blocker}
          </div>
        )}

        {/* Revision Changed Guard Banner */}
        {revRequired && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/50 bg-amber-400/15 px-2.5 py-2 text-xs text-amber-200"
            data-testid="feed-revision-warning"
          >
            <span>
              Revision changed ({revRequired.previous_version} → {revRequired.current_version}) —
              review updated proof before shipping.
            </span>
            {onMarkRevisionReviewed && (
              <button
                type="button"
                onClick={() => onMarkRevisionReviewed(currentPacket.card_key)}
                className="min-h-[44px] rounded-lg bg-amber-300 px-2.5 text-xs font-bold text-black"
                data-testid="feed-mark-revision-reviewed-btn"
              >
                Mark reviewed
              </button>
            )}
          </div>
        )}

        {/* Primary Media Clip */}
        <ClipPlayer
          snip={currentPacket.snip}
          cardKey={currentPacket.card_key}
          initialPositionS={curState?.playback_position_s ?? 0}
          paused={paused}
          captionsOn={captionsOn}
          activeChapterId={activeChapterId}
          restoreNonce={restoreNonce}
          chapterPresentation={currentChapterPresentation}
          onPausedChange={onPausedChange}
          onCaptionsChange={onCaptionsChange}
          onActiveChapterChange={(chId) => onActiveChapterChange(chId)}
          onPositionChange={handlePositionUpdate}
          onOpenEvidence={(criterionId, chapterId) => {
            const wasPlaying = !paused
            onPausedChange(true)
            onUpdatePlaybackPosition(currentPacket.card_key, latestPosRef.current)
            onOpenCardDetail(currentPacket.card_key, {
              section: 'checks',
              criterionId,
              snapshot: {
                positionS: latestPosRef.current,
                wasPlaying,
                captionsOn,
                chapterId: chapterId ?? activeChapterId,
              },
            })
          }}
          onSelectChapterCard={(targetKey) => {
            if (feedCards.some((p) => p.card_key === targetKey)) {
              onSelectActiveKey(targetKey)
            }
          }}
        />

        {/* Intent (1 sentence) & Remaining Question */}
        <div className="space-y-1.5 pt-0.5">
          <p className="text-sm font-medium leading-snug text-ink-high">
            {currentPacket.recommendation.intent}
          </p>
          {currentPacket.recommendation.remaining_question && (
            <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-100">
              {currentPacket.recommendation.remaining_question}
            </p>
          )}
        </div>
      </div>

      {pendingCount === 0 && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-center space-y-2">
          <p className="text-xs font-semibold text-emerald-200">
            All exception clips have a decision or open request.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onBackToSummary}
              className="min-h-[44px] flex-1 rounded-lg border border-slate-600 bg-surface-panel text-xs font-semibold text-ink-high"
            >
              Queue summary
            </button>
            {selectedCount > 0 && (
              <button
                type="button"
                onClick={onOpenBatchConfirm}
                className="min-h-[44px] flex-1 rounded-lg bg-emerald-400 text-xs font-bold text-black"
              >
                Approve selected ({selectedCount})
              </button>
            )}
          </div>
        </div>
      )}
      </div>

      {/* Two Matching Labelled Thumb Gesture Buttons — always pinned inside visible safe area */}
      <div className="tinsnips-safe-bottom shrink-0 border-t border-slate-800/80 bg-surface-base pt-2">
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => openSkipSheet('menu')}
            className="min-h-[50px] rounded-xl border border-amber-400/50 bg-amber-400/15 px-3 text-sm font-bold text-amber-200 active:bg-amber-400/25"
            data-testid="feed-skip-btn"
          >
            ← Skip
          </button>
          <button
            type="button"
            onClick={triggerShip}
            className={`min-h-[50px] rounded-xl px-3 text-sm font-bold ${
              revRequired
                ? 'border border-amber-400/50 bg-amber-400/20 text-amber-200'
                : 'bg-emerald-400 text-black active:bg-emerald-300'
            }`}
            data-testid="feed-ship-btn"
          >
            {revRequired ? 'Review update first' : 'Ship →'}
          </button>
        </div>
      </div>

      {/* On-Card Skip Sheet */}
      {skipOpen && (
        <SkipSheet
          packet={currentPacket}
          savedPositionS={skipSnapshotPosS}
          initialMode={editSkipMode}
          initialText={editInitialText}
          onCancel={handleCancelSkip}
          onChooseLater={() => {
            setSkipOpen(false)
            onSkipLater(currentPacket.card_key, skipSnapshotPosS)
            setUndoBanner({
              cardKey: currentPacket.card_key,
              message: `Marked ${currentPacket.card_key} Later (resumes at ${Math.floor(skipSnapshotPosS)}s)`,
              prevChoice: curChoice,
            })
            const nextKey = findNextPendingKey(currentPacket.card_key)
            if (nextKey) onSelectActiveKey(nextKey)
          }}
          onConfirmMoreEvidence={(text, prefilledFrom) => {
            setSkipOpen(false)
            if (editSkipMode === 'more_evidence' && curChoice?.kind === 'more_evidence') {
              onEditFeedback(currentPacket.card_key, text)
            } else {
              onSkipMoreEvidence(currentPacket.card_key, text, prefilledFrom)
              const nextKey = findNextPendingKey(currentPacket.card_key)
              if (nextKey) onSelectActiveKey(nextKey)
            }
          }}
          onConfirmRequestChanges={(reason) => {
            setSkipOpen(false)
            if (editSkipMode === 'request_changes' && curChoice?.kind === 'request_changes') {
              onEditFeedback(currentPacket.card_key, reason)
            } else {
              onSkipRequestChanges(currentPacket.card_key, reason)
              setUndoBanner({
                cardKey: currentPacket.card_key,
                message: `Staged return to owner for ${currentPacket.card_key}`,
                prevChoice: curChoice,
              })
              const nextKey = findNextPendingKey(currentPacket.card_key)
              if (nextKey) onSelectActiveKey(nextKey)
            }
          }}
        />
      )}
    </div>
  )
}
