import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  getCardDestination,
  isCardApprovalEligible,
  matchesQueueFilter,
  SampleTinSnipsAdapter,
} from './adapter'
import {
  BatchConfirmSheet,
  ReceiptSheet,
  ReturnConfirmSheet,
} from './BatchConfirmSheet'
import { CardDetailSheet } from './CardDetailSheet'
import { QueueSummaryView } from './QueueSummaryView'
import { SampleBanner } from './SampleBanner'
import { TinSnipsFeedView } from './TinSnipsFeedView'
import type {
  ApprovalRecord,
  BatchSelection,
  ReturnRecord,
  TinSnipsAdapter,
  TinSnipsWorkspaceState,
} from './types'

interface TinSnipsAppProps {
  adapter?: TinSnipsAdapter
}

export const TinSnipsApp: React.FC<TinSnipsAppProps> = ({ adapter: propAdapter }) => {
  const adapter = useMemo(() => propAdapter ?? new SampleTinSnipsAdapter(), [propAdapter])
  const [state, setState] = useState<TinSnipsWorkspaceState>(() => adapter.loadInitialState())
  const [view, setView] = useState<'summary' | 'feed'>('summary')
  const [feedPaused, setFeedPaused] = useState(false)
  const [feedCaptionsOn, setFeedCaptionsOn] = useState(true)
  const [feedActiveChapterId, setFeedActiveChapterId] = useState<string | null>(null)
  const [feedRestoreNonce, setFeedRestoreNonce] = useState(0)
  const [detailTarget, setDetailTarget] = useState<{
    cardKey: string
    section: 'context' | 'checks'
    criterionId: string | null
    fromFeed: boolean
    returnSnapshot?: {
      cardKey: string
      chapterId: string | null
      positionS: number
      wasPlaying: boolean
      captionsOn: boolean
      packetVersion: string
      buildRevision: string
    }
  } | null>(null)
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false)
  const [simulateMixedOutcomes, setSimulateMixedOutcomes] = useState(true)
  const [returnConfirmOpen, setReturnConfirmOpen] = useState(false)
  const [receipt, setReceipt] = useState<{
    approval: ApprovalRecord | null
    returnRecord: ReturnRecord | null
  } | null>(null)

  const updateState = useCallback(
    (updater: (prev: TinSnipsWorkspaceState) => TinSnipsWorkspaceState) => {
      setState((prev) => {
        const next = updater(prev)
        adapter.persistState(next)
        return next
      })
    },
    [adapter],
  )

  // Keep localStorage synced on initial load if empty
  useEffect(() => {
    adapter.persistState(state)
  }, [adapter])

  const handleResetSample = () => {
    const fresh = adapter.resetSample()
    setState(fresh)
    setView('summary')
    setDetailTarget(null)
    setBatchConfirmOpen(false)
    setReturnConfirmOpen(false)
    setReceipt(null)
  }

  const handleToggleCard = (cardKey: string) => {
    updateState((prev) => {
      const pkt = prev.packets.find((p) => p.card_key === cardKey)
      if (!pkt || !isCardApprovalEligible(pkt, prev.card_states[cardKey])) return prev
      const exists = prev.selected_keys.includes(cardKey)
      return {
        ...prev,
        selected_keys: exists
          ? prev.selected_keys.filter((k) => k !== cardKey)
          : [...prev.selected_keys, cardKey],
      }
    })
  }

  const handleSelectAllInFilter = (eligibleKeysInView: string[]) => {
    updateState((prev) => ({
      ...prev,
      selected_keys: Array.from(new Set([...prev.selected_keys, ...eligibleKeysInView])),
    }))
  }

  const handleClearSelection = () => {
    updateState((prev) => ({ ...prev, selected_keys: [] }))
  }

  const handleToggleGroup = (groupId: string) => {
    updateState((prev) => {
      const groupEligibleKeys = prev.packets
        .filter(
          (p) =>
            p.group_id === groupId && isCardApprovalEligible(p, prev.card_states[p.card_key]),
        )
        .map((p) => p.card_key)

      const selectedSet = new Set(prev.selected_keys)
      const allSelected =
        groupEligibleKeys.length > 0 && groupEligibleKeys.every((k) => selectedSet.has(k))

      if (allSelected) {
        const groupSet = new Set(groupEligibleKeys)
        return {
          ...prev,
          selected_keys: prev.selected_keys.filter((k) => !groupSet.has(k)),
        }
      }
      return {
        ...prev,
        selected_keys: Array.from(new Set([...prev.selected_keys, ...groupEligibleKeys])),
      }
    })
  }

  const handleUpdatePlaybackPosition = useCallback(
    (cardKey: string, positionS: number) => {
      updateState((prev) => {
        const cur = prev.card_states[cardKey] ?? {
          choice: null,
          playback_position_s: 0,
          evidence_request: null,
        }
        if (Math.abs(cur.playback_position_s - positionS) < 0.2) return prev
        return {
          ...prev,
          card_states: {
            ...prev.card_states,
            [cardKey]: {
              ...cur,
              playback_position_s: positionS,
            },
          },
        }
      })
    },
    [updateState],
  )

  const handleShipCard = (cardKey: string) => {
    updateState((prev) => {
      const pkt = prev.packets.find((p) => p.card_key === cardKey)
      if (!pkt) return prev
      const dest = getCardDestination(pkt)
      const cur = prev.card_states[cardKey] ?? {
        choice: null,
        playback_position_s: 0,
        evidence_request: null,
      }
      return {
        ...prev,
        selected_keys: prev.selected_keys.includes(cardKey)
          ? prev.selected_keys
          : [...prev.selected_keys, cardKey],
        card_states: {
          ...prev.card_states,
          [cardKey]: {
            ...cur,
            choice: { kind: 'ship', destination: dest },
          },
        },
      }
    })
  }

  const handleSkipLater = (cardKey: string, positionS: number) => {
    updateState((prev) => {
      const cur = prev.card_states[cardKey] ?? {
        choice: null,
        playback_position_s: 0,
        evidence_request: null,
      }
      return {
        ...prev,
        selected_keys: prev.selected_keys.filter((k) => k !== cardKey),
        card_states: {
          ...prev.card_states,
          [cardKey]: {
            ...cur,
            playback_position_s: positionS,
            choice: { kind: 'later', position_s: positionS },
          },
        },
      }
    })
  }

  const handleSkipMoreEvidence = (
    cardKey: string,
    text: string,
    prefilledFrom: string | null,
  ) => {
    const now = new Date().toISOString()
    updateState((prev) => {
      const pkt = prev.packets.find((p) => p.card_key === cardKey)
      const cur = prev.card_states[cardKey] ?? {
        choice: null,
        playback_position_s: 0,
        evidence_request: null,
      }
      return {
        ...prev,
        selected_keys: prev.selected_keys.filter((k) => k !== cardKey),
        card_states: {
          ...prev.card_states,
          [cardKey]: {
            ...cur,
            choice: {
              kind: 'more_evidence',
              request_text: text,
              prefilled_from: prefilledFrom,
              confirmed_at: now,
            },
            evidence_request: {
              request_id: `req-${cardKey.toLowerCase()}-${Date.now()}`,
              card_key: cardKey,
              review_cycle_id: pkt?.review_cycle_id ?? 'rc-1',
              text,
              requested_at: now,
              state: 'open',
              result: { evidence_ids: [], blocker: null },
            },
          },
        },
      }
    })
  }

  const handleSkipRequestChanges = (cardKey: string, reason: string) => {
    const now = new Date().toISOString()
    updateState((prev) => {
      const cur = prev.card_states[cardKey] ?? {
        choice: null,
        playback_position_s: 0,
        evidence_request: null,
      }
      return {
        ...prev,
        selected_keys: prev.selected_keys.filter((k) => k !== cardKey),
        card_states: {
          ...prev.card_states,
          [cardKey]: {
            ...cur,
            choice: {
              kind: 'request_changes',
              reason,
              confirmed_at: now,
            },
          },
        },
      }
    })
  }

  const handleUndoChoice = (cardKey: string) => {
    updateState((prev) => {
      const pkt = prev.packets.find((p) => p.card_key === cardKey)
      const cur = prev.card_states[cardKey]
      if (!cur) return prev
      const shouldDropSelection =
        !pkt?.recommendation.eligible || Boolean(cur.evidence_request)
      return {
        ...prev,
        selected_keys: shouldDropSelection
          ? prev.selected_keys.filter((k) => k !== cardKey)
          : prev.selected_keys,
        card_states: {
          ...prev.card_states,
          [cardKey]: {
            ...cur,
            choice: null,
            evidence_request:
              cur.evidence_request?.state === 'open' ? null : cur.evidence_request,
          },
        },
      }
    })
  }

  const handleEditFeedback = (cardKey: string, nextText: string) => {
    updateState((prev) => {
      const cur = prev.card_states[cardKey]
      if (!cur || !cur.choice) return prev
      if (cur.choice.kind === 'more_evidence') {
        return {
          ...prev,
          card_states: {
            ...prev.card_states,
            [cardKey]: {
              ...cur,
              choice: { ...cur.choice, request_text: nextText },
              evidence_request: cur.evidence_request
                ? { ...cur.evidence_request, text: nextText }
                : null,
            },
          },
        }
      }
      if (cur.choice.kind === 'request_changes') {
        return {
          ...prev,
          card_states: {
            ...prev.card_states,
            [cardKey]: {
              ...cur,
              choice: { ...cur.choice, reason: nextText },
            },
          },
        }
      }
      return prev
    })
  }

  const handleSimulateEvidenceOutcome = (cardKey: string, outcome: 'answered' | 'blocked') => {
    setState((prev) => adapter.simulateEvidenceOutcome(prev, cardKey, outcome))
  }

  const handleSimulateLaterArrival = () => {
    setState((prev) => adapter.simulateLaterArrival(prev))
  }

  const handleSimulateRevisionChange = (cardKey: string) => {
    if (!adapter.simulateRevisionChange) return
    setState((prev) => adapter.simulateRevisionChange!(prev, cardKey))
  }

  const handleMarkRevisionReviewed = (cardKey: string) => {
    updateState((prev) => {
      const cur = prev.card_states[cardKey]
      if (!cur) return prev
      return {
        ...prev,
        card_states: {
          ...prev.card_states,
          [cardKey]: {
            ...cur,
            revision_review_required: null,
          },
        },
        notice: `${cardKey} updated proof marked reviewed.`,
      }
    })
  }

  const handleCloseDetail = () => {
    if (detailTarget?.returnSnapshot) {
      const snap = detailTarget.returnSnapshot
      const latestPkt = state.packets.find((p) => p.card_key === snap.cardKey)
      const revisionChanged = Boolean(
        latestPkt &&
          (latestPkt.packet_version !== snap.packetVersion ||
            latestPkt.build.revision !== snap.buildRevision ||
            state.card_states[snap.cardKey]?.revision_review_required),
      )

      updateState((prev) => {
        const cur = prev.card_states[snap.cardKey] ?? {
          choice: null,
          playback_position_s: snap.positionS,
          evidence_request: null,
        }
        return {
          ...prev,
          active_exception_key: snap.cardKey,
          selected_keys: revisionChanged
            ? prev.selected_keys.filter((k) => k !== snap.cardKey)
            : prev.selected_keys,
          card_states: {
            ...prev.card_states,
            [snap.cardKey]: {
              ...cur,
              playback_position_s: snap.positionS,
              revision_review_required: revisionChanged
                ? cur.revision_review_required ?? {
                    previous_version: snap.packetVersion,
                    current_version: latestPkt?.packet_version ?? snap.packetVersion,
                  }
                : null,
            },
          },
        }
      })

      setFeedActiveChapterId(snap.chapterId)
      setFeedCaptionsOn(snap.captionsOn)
      setFeedPaused(revisionChanged ? true : !snap.wasPlaying)
      setFeedRestoreNonce((n) => n + 1)
    }
    setDetailTarget(null)
  }

  const selectedPackets = useMemo(() => {
    const selectedSet = new Set(state.selected_keys)
    return state.packets.filter((p) => selectedSet.has(p.card_key))
  }, [state.packets, state.selected_keys])

  const hiddenSelectedCount = useMemo(
    () =>
      selectedPackets.filter(
        (p) =>
          !matchesQueueFilter(
            p,
            state.active_filter,
            state.search_query,
            state.card_states[p.card_key],
          ),
      ).length,
    [selectedPackets, state.active_filter, state.search_query, state.card_states],
  )

  const returnPackets = useMemo(
    () =>
      state.packets
        .map((p) => {
          const ch = state.card_states[p.card_key]?.choice
          return ch?.kind === 'request_changes' ? { packet: p, reason: ch.reason } : null
        })
        .filter((x): x is { packet: (typeof state.packets)[number]; reason: string } => x !== null),
    [state.packets, state.card_states],
  )

  const handleConfirmBatchApprove = () => {
    const selection: BatchSelection = {
      selection_id: `sel-${Date.now()}`,
      snapshot_id: state.snapshot_id,
      filter: state.active_filter,
      simulate_mixed_outcomes: adapter.isSample && simulateMixedOutcomes && selectedPackets.length >= 2,
      items: selectedPackets.map((p) => ({
        card_key: p.card_key,
        review_cycle_id: p.review_cycle_id,
        contract_version: p.contract_version,
        packet_version: p.packet_version,
        build_revision: p.build.revision,
        verb: 'accept',
        destination: getCardDestination(p),
      })),
    }
    const { nextState, record } = adapter.simulateBatchApprove(state, selection)
    setState(nextState)
    setBatchConfirmOpen(false)
    setReceipt({ approval: record, returnRecord: null })
  }

  const handleConfirmReturn = () => {
    const keys = returnPackets.map((r) => r.packet.card_key)
    const { nextState, record } = adapter.simulateReturnChanges(state, keys)
    setState(nextState)
    setReturnConfirmOpen(false)
    setReceipt({ approval: null, returnRecord: record })
  }

  const detailPacket = detailTarget
    ? state.packets.find((p) => p.card_key === detailTarget.cardKey) ?? null
    : null

  const hasRealFootage = useMemo(
    () => state.packets.some((p) => Boolean(p.is_real_footage)),
    [state.packets],
  )

  return (
    <div className={`tinsnips-root ${view === 'feed' ? 'tinsnips-feed-shell' : ''}`}>
      <SampleBanner
        onResetSample={handleResetSample}
        isSample={adapter.isSample}
        hasRealFootage={hasRealFootage}
      />

      <main className={view === 'feed' ? 'flex-1 min-h-0 flex flex-col' : ''}>
        {view === 'summary' ? (
          <QueueSummaryView
            packets={state.packets}
            groups={state.groups}
            cardStates={state.card_states}
            selectedKeys={state.selected_keys}
            activeFilter={state.active_filter}
            searchQuery={state.search_query}
            currentPage={state.current_page}
            laterArrivalInjected={state.later_arrival_injected}
            notice={state.notice}
            onDismissNotice={() => updateState((prev) => ({ ...prev, notice: null }))}
            onChangeFilter={(filter) =>
              updateState((prev) => ({ ...prev, active_filter: filter, current_page: 1 }))
            }
            onChangeSearch={(query) =>
              updateState((prev) => ({ ...prev, search_query: query, current_page: 1 }))
            }
            onChangePage={(page) => updateState((prev) => ({ ...prev, current_page: page }))}
            onToggleCard={handleToggleCard}
            onSelectAllInFilter={handleSelectAllInFilter}
            onClearSelection={handleClearSelection}
            onToggleGroup={handleToggleGroup}
            onOpenCardDetail={(key) =>
              setDetailTarget({ cardKey: key, section: 'context', criterionId: null, fromFeed: false })
            }
            onOpenTinSnips={(key) => {
              if (key) {
                updateState((prev) => ({ ...prev, active_exception_key: key }))
              }
              setView('feed')
            }}
            onOpenBatchConfirm={() => {
              setSimulateMixedOutcomes(selectedPackets.length >= 3)
              setBatchConfirmOpen(true)
            }}
            onOpenReturnConfirm={() => setReturnConfirmOpen(true)}
            onViewLastReceipt={
              state.last_approval || state.last_return
                ? () =>
                    setReceipt({
                      approval: state.last_approval,
                      returnRecord: state.last_return,
                    })
                : undefined
            }
            lastApprovalAcceptedCount={
              state.last_approval?.items.filter((i) => i.result === 'accepted').length ?? 0
            }
            onSimulateLaterArrival={handleSimulateLaterArrival}
            onSimulateEvidenceOutcome={handleSimulateEvidenceOutcome}
          />
        ) : (
          <TinSnipsFeedView
            packets={state.packets}
            cardStates={state.card_states}
            presentationOverlays={state.presentation_overlays}
            activeKey={state.active_exception_key}
            selectedCount={state.selected_keys.length}
            paused={feedPaused}
            captionsOn={feedCaptionsOn}
            activeChapterId={feedActiveChapterId}
            restoreNonce={feedRestoreNonce}
            onPausedChange={setFeedPaused}
            onCaptionsChange={setFeedCaptionsOn}
            onActiveChapterChange={setFeedActiveChapterId}
            onSelectActiveKey={(key) => {
              setFeedPaused(false)
              setFeedActiveChapterId(null)
              updateState((prev) => ({ ...prev, active_exception_key: key }))
            }}
            onBackToSummary={() => setView('summary')}
            onOpenBatchConfirm={() => {
              setSimulateMixedOutcomes(selectedPackets.length >= 3)
              setBatchConfirmOpen(true)
            }}
            onOpenCardDetail={(key, opts) => {
              const pkt = state.packets.find((p) => p.card_key === key)
              setDetailTarget({
                cardKey: key,
                section: opts?.section ?? 'context',
                criterionId: opts?.criterionId ?? null,
                fromFeed: true,
                returnSnapshot: opts?.snapshot
                  ? {
                      cardKey: key,
                      chapterId: opts.snapshot.chapterId,
                      positionS: opts.snapshot.positionS,
                      wasPlaying: opts.snapshot.wasPlaying,
                      captionsOn: opts.snapshot.captionsOn,
                      packetVersion: pkt?.packet_version ?? '',
                      buildRevision: pkt?.build.revision ?? '',
                    }
                  : undefined,
              })
            }}
            onUpdatePlaybackPosition={handleUpdatePlaybackPosition}
            onShipCard={handleShipCard}
            onSkipLater={handleSkipLater}
            onSkipMoreEvidence={handleSkipMoreEvidence}
            onSkipRequestChanges={handleSkipRequestChanges}
            onUndoChoice={handleUndoChoice}
            onEditFeedback={handleEditFeedback}
            onSimulateEvidenceOutcome={handleSimulateEvidenceOutcome}
            onMarkRevisionReviewed={handleMarkRevisionReviewed}
          />
        )}
      </main>

      {detailPacket && detailTarget && (
        <CardDetailSheet
          packet={detailPacket}
          overlay={state.presentation_overlays?.[detailPacket.card_key]}
          cardState={state.card_states[detailPacket.card_key]}
          isSelected={state.selected_keys.includes(detailPacket.card_key)}
          initialSection={detailTarget.section}
          focusedCriterionId={detailTarget.criterionId}
          openedFromFeed={detailTarget.fromFeed}
          isSample={adapter.isSample}
          onClose={handleCloseDetail}
          onToggleSelect={handleToggleCard}
          onUndoChoice={handleUndoChoice}
          onEditFeedback={handleEditFeedback}
          onOpenInTinSnips={
            detailPacket.snip && !detailPacket.recommendation.eligible
              ? (key) => {
                  updateState((prev) => ({ ...prev, active_exception_key: key }))
                  setView('feed')
                }
              : undefined
          }
          onSimulateEvidence={handleSimulateEvidenceOutcome}
          onMarkRevisionReviewed={handleMarkRevisionReviewed}
          onSimulateRevisionChange={
            adapter.simulateRevisionChange ? handleSimulateRevisionChange : undefined
          }
        />
      )}

      {batchConfirmOpen && (
        <BatchConfirmSheet
          selectedPackets={selectedPackets}
          hiddenSelectedCount={hiddenSelectedCount}
          isSample={adapter.isSample}
          simulateMixedOutcomes={simulateMixedOutcomes}
          onToggleMixedOutcomes={setSimulateMixedOutcomes}
          onRemoveCard={handleToggleCard}
          onCancel={() => setBatchConfirmOpen(false)}
          onConfirmApprove={handleConfirmBatchApprove}
        />
      )}

      {returnConfirmOpen && (
        <ReturnConfirmSheet
          returnPackets={returnPackets}
          isSample={adapter.isSample}
          onCancel={() => setReturnConfirmOpen(false)}
          onConfirmReturn={handleConfirmReturn}
        />
      )}

      {receipt && (
        <ReceiptSheet
          approval={receipt.approval}
          returnRecord={receipt.returnRecord}
          onClose={() => setReceipt(null)}
        />
      )}
    </div>
  )
}
