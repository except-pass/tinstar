import React, { useMemo } from 'react'
import { getCardDestination, isCardApprovalEligible, matchesQueueFilter } from './adapter'
import type {
  CardGroup,
  CardReviewState,
  QueueFilterKey,
  ReviewPacket,
} from './types'

interface QueueSummaryViewProps {
  packets: ReviewPacket[]
  groups: CardGroup[]
  cardStates: Record<string, CardReviewState>
  selectedKeys: string[]
  activeFilter: QueueFilterKey
  searchQuery: string
  currentPage: number
  laterArrivalInjected: boolean
  notice: string | null
  onDismissNotice: () => void
  onChangeFilter: (filter: QueueFilterKey) => void
  onChangeSearch: (query: string) => void
  onChangePage: (page: number) => void
  onToggleCard: (cardKey: string) => void
  onSelectAllInFilter: (cardKeys: string[]) => void
  onClearSelection: () => void
  onToggleGroup: (groupId: string) => void
  onOpenCardDetail: (cardKey: string) => void
  onOpenTinSnips: (cardKey?: string) => void
  onOpenBatchConfirm: () => void
  onOpenReturnConfirm: () => void
  onViewLastReceipt?: () => void
  lastApprovalAcceptedCount?: number
  onSimulateLaterArrival: () => void
  onSimulateEvidenceOutcome: (cardKey: string, outcome: 'answered' | 'blocked') => void
}

const PAGE_SIZE = 8

export const QueueSummaryView: React.FC<QueueSummaryViewProps> = ({
  packets,
  groups,
  cardStates,
  selectedKeys,
  activeFilter,
  searchQuery,
  currentPage,
  laterArrivalInjected,
  notice,
  onDismissNotice,
  onChangeFilter,
  onChangeSearch,
  onChangePage,
  onToggleCard,
  onSelectAllInFilter,
  onClearSelection,
  onToggleGroup,
  onOpenCardDetail,
  onOpenTinSnips,
  onOpenBatchConfirm,
  onOpenReturnConfirm,
  onViewLastReceipt,
  lastApprovalAcceptedCount = 0,
  onSimulateLaterArrival,
  onSimulateEvidenceOutcome,
}) => {
  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys])

  const stats = useMemo(() => {
    let acceptTotal = 0
    let acceptDone = 0
    let acceptWaiting = 0
    let exceptions = 0
    let gathering = 0

    for (const p of packets) {
      if (p.recommendation.action === 'gathering') {
        gathering++
      } else if (p.recommendation.eligible) {
        acceptTotal++
        if (getCardDestination(p) === 'Done') acceptDone++
        else acceptWaiting++
      } else {
        exceptions++
      }
    }
    return { acceptTotal, acceptDone, acceptWaiting, exceptions, gathering }
  }, [packets])

  const filteredPackets = useMemo(
    () =>
      packets.filter((p) =>
        matchesQueueFilter(p, activeFilter, searchQuery, cardStates[p.card_key]),
      ),
    [packets, activeFilter, searchQuery, cardStates],
  )

  const totalPages = Math.max(1, Math.ceil(filteredPackets.length / PAGE_SIZE))
  const safePage = Math.min(currentPage, totalPages)
  const pagePackets = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE
    return filteredPackets.slice(start, start + PAGE_SIZE)
  }, [filteredPackets, safePage])

  const eligibleInFilter = useMemo(
    () =>
      filteredPackets
        .filter((p) => isCardApprovalEligible(p, cardStates[p.card_key]))
        .map((p) => p.card_key),
    [filteredPackets, cardStates],
  )

  const selectedPackets = useMemo(
    () => packets.filter((p) => selectedSet.has(p.card_key)),
    [packets, selectedSet],
  )
  const selectedDoneCount = selectedPackets.filter(
    (p) => getCardDestination(p) === 'Done',
  ).length
  const selectedWaitingCount = selectedPackets.filter(
    (p) => getCardDestination(p) === 'Waiting for Prod Release',
  ).length

  const returnStagedKeys = useMemo(
    () =>
      packets
        .filter((p) => cardStates[p.card_key]?.choice?.kind === 'request_changes')
        .map((p) => p.card_key),
    [packets, cardStates],
  )

  const openEvidenceCards = useMemo(
    () =>
      packets.filter((p) => cardStates[p.card_key]?.evidence_request?.state === 'open'),
    [packets, cardStates],
  )

  const filterChips: Array<{ key: QueueFilterKey; label: string }> = [
    { key: 'all', label: `All (${packets.length})` },
    { key: 'eligible', label: `Eligible (${stats.acceptTotal})` },
    { key: 'done', label: `Done (${stats.acceptDone})` },
    { key: 'waiting_prod', label: `Waiting Prod (${stats.acceptWaiting})` },
    { key: 'exceptions', label: `Exceptions (${stats.exceptions})` },
    { key: 'gathering', label: `Gathering (${stats.gathering})` },
    { key: 'group_checkout', label: 'Checkout Group' },
    { key: 'group_telemetry', label: 'Telemetry Group' },
  ]

  return (
    <div
      className="mx-auto flex w-full max-w-[460px] flex-col gap-3 px-4 pb-28 pt-3"
      data-testid="queue-summary-view"
    >
      {/* Notice Banner */}
      {notice && (
        <div
          className="flex items-center justify-between gap-2 rounded-xl border border-primary/40 bg-primary/10 px-3 py-2 text-xs text-ink-high"
          data-testid="queue-notice"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={onDismissNotice}
            className="min-h-[44px] shrink-0 px-2 font-semibold text-primary"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Compact Summary of the Whole Queue */}
      <section
        className="rounded-2xl border border-slate-700/80 bg-surface-panel p-3.5 space-y-3"
        aria-label="Queue summary"
        data-testid="queue-stats-card"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-low">
              Review Queue · {packets.length} cards
            </div>
            <h1 className="mt-0.5 text-lg font-bold text-ink-high">
              Inspector would accept {stats.acceptTotal}
            </h1>
            <p className="text-xs text-ink-mid">
              {stats.acceptDone} → Done · {stats.acceptWaiting} → Waiting for Prod Release
            </p>
          </div>
          <div className="flex flex-col items-end gap-1">
            <span className="rounded-lg border border-slate-700 bg-surface-raised px-2 py-1 text-[11px] text-ink-mid">
              {stats.gathering} gathering
            </span>
            {onViewLastReceipt && (
              <button
                type="button"
                onClick={onViewLastReceipt}
                className="min-h-[44px] rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2 text-[11px] font-semibold text-emerald-300"
                data-testid="view-last-receipt-btn"
              >
                Last receipt ({lastApprovalAcceptedCount})
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => onOpenTinSnips()}
            className="min-h-[48px] rounded-xl border border-amber-400/50 bg-amber-400/15 px-3 py-2 text-left active:bg-amber-400/25"
            data-testid="open-tinsnips-btn"
          >
            <div className="text-xs font-bold text-amber-200">
              Review {stats.exceptions} exceptions →
            </div>
            <div className="text-[11px] text-amber-200/80">Open TinSnips clip feed</div>
          </button>

          <button
            type="button"
            disabled={laterArrivalInjected}
            onClick={onSimulateLaterArrival}
            className="min-h-[48px] rounded-xl border border-slate-700 bg-surface-raised px-3 py-2 text-left disabled:opacity-50 active:bg-surface-hover"
            data-testid="simulate-arrival-btn"
          >
            <div className="text-xs font-semibold text-ink-high">
              {laterArrivalInjected ? 'DEMO-25 arrived' : 'Sample: New arrival'}
            </div>
            <div className="text-[11px] text-ink-mid">Never auto-selected</div>
          </button>
        </div>
      </section>

      {/* Open Evidence Requests (Sample Quick Simulator) */}
      {openEvidenceCards.length > 0 && (
        <section
          className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 space-y-2"
          data-testid="open-evidence-requests-panel"
        >
          <div className="text-xs font-semibold text-sky-200">
            Waiting for evidence ({openEvidenceCards.length})
          </div>
          {openEvidenceCards.map((pkt) => (
            <div key={pkt.card_key} className="space-y-1.5 border-t border-sky-500/20 pt-2">
              <div className="text-xs text-ink-high">
                <span className="tinsnips-mono font-bold text-sky-200">{pkt.card_key}</span>:{' '}
                {cardStates[pkt.card_key]?.evidence_request?.text}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => onSimulateEvidenceOutcome(pkt.card_key, 'answered')}
                  className="min-h-[44px] rounded-lg border border-emerald-500/50 bg-emerald-500/15 px-2 text-xs font-semibold text-emerald-200"
                >
                  Sample: New proof
                </button>
                <button
                  type="button"
                  onClick={() => onSimulateEvidenceOutcome(pkt.card_key, 'blocked')}
                  className="min-h-[44px] rounded-lg border border-rose-500/50 bg-rose-500/15 px-2 text-xs font-semibold text-rose-200"
                >
                  Sample: Blocker
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Groups Quick Select */}
      <section className="space-y-2" aria-label="Groups">
        {groups.map((grp) => {
          const groupCards = packets.filter((p) => p.group_id === grp.group_id)
          const groupEligible = groupCards.filter((p) =>
            isCardApprovalEligible(p, cardStates[p.card_key]),
          )
          const groupExcluded = groupCards.length - groupEligible.length
          const allGroupSelected =
            groupEligible.length > 0 &&
            groupEligible.every((p) => selectedSet.has(p.card_key))

          return (
            <div
              key={grp.group_id}
              className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-surface-panel px-3 py-2"
              data-testid={`group-card-${grp.group_id}`}
            >
              <div className="min-w-0">
                <div className="text-xs font-bold text-ink-high">{grp.title}</div>
                <div className="text-[11px] text-ink-mid">
                  {groupEligible.length} eligible
                  {groupExcluded > 0 ? ` · ${groupExcluded} exception excluded` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => onToggleGroup(grp.group_id)}
                className={`min-h-[44px] shrink-0 rounded-lg border px-3 text-xs font-semibold ${
                  allGroupSelected
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                    : 'border-primary/50 bg-primary/15 text-primary'
                }`}
                data-testid={`select-group-${grp.group_id}`}
              >
                {allGroupSelected ? 'Deselect group' : `Select group (${groupEligible.length})`}
              </button>
            </div>
          )
        })}
      </section>

      {/* Filters & Search */}
      <div className="space-y-2">
        <div
          className="tinsnips-no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-1"
          role="group"
          aria-label="Queue filters"
        >
          {filterChips.map((chip) => {
            const active = activeFilter === chip.key
            return (
              <button
                key={chip.key}
                type="button"
                onClick={() => onChangeFilter(chip.key)}
                className={`min-h-[44px] shrink-0 rounded-full border px-3 text-xs font-semibold ${
                  active
                    ? 'border-primary bg-primary/20 text-primary'
                    : 'border-slate-700 bg-surface-panel text-ink-mid'
                }`}
                data-testid={`filter-${chip.key}`}
              >
                {chip.label}
              </button>
            )
          })}
        </div>

        <input
          id="tinsnips-queue-search"
          name="queueSearch"
          type="search"
          value={searchQuery}
          onChange={(e) => onChangeSearch(e.target.value)}
          placeholder="Search cards (e.g. DEMO-4, checkout)..."
          aria-label="Search cards"
          className="min-h-[44px] w-full rounded-xl border border-slate-700 bg-surface-panel px-3 text-sm text-ink-high placeholder:text-ink-low focus:border-primary focus:outline-none"
          data-testid="queue-search-input"
        />

        {/* Filter-Scoped Batch Selection Controls */}
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            disabled={eligibleInFilter.length === 0}
            onClick={() => onSelectAllInFilter(eligibleInFilter)}
            className="min-h-[44px] flex-1 rounded-xl border border-primary/50 bg-primary/15 px-3 text-xs font-bold text-primary disabled:opacity-40"
            data-testid="select-all-in-filter-btn"
          >
            Select all eligible in view ({eligibleInFilter.length})
          </button>
          {selectedKeys.length > 0 && (
            <button
              type="button"
              onClick={onClearSelection}
              className="min-h-[44px] rounded-xl border border-slate-700 bg-surface-raised px-3 text-xs font-semibold text-ink-mid"
              data-testid="clear-selection-btn"
            >
              Clear ({selectedKeys.length})
            </button>
          )}
        </div>
      </div>

      {/* Paginated Card List */}
      <div className="space-y-2" data-testid="queue-card-list">
        {pagePackets.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-surface-panel p-6 text-center text-xs text-ink-mid">
            No cards match this filter.
          </div>
        ) : (
          pagePackets.map((pkt) => {
            const st = cardStates[pkt.card_key]
            const eligible = isCardApprovalEligible(pkt, st)
            const selected = selectedSet.has(pkt.card_key)
            const dest = getCardDestination(pkt)
            const choice = st?.choice

            let statusTag = 'Eligible'
            let statusCls = 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
            if (pkt.recommendation.action === 'gathering') {
              statusTag = 'Gathering'
              statusCls = 'bg-slate-700/50 text-ink-mid border-slate-600'
            } else if (st?.evidence_request?.state === 'open') {
              statusTag = 'Waiting evidence'
              statusCls = 'bg-sky-500/15 text-sky-200 border-sky-500/40'
            } else if (choice?.kind === 'request_changes') {
              statusTag = 'Return: Changes'
              statusCls = 'bg-rose-500/15 text-rose-200 border-rose-500/40'
            } else if (choice?.kind === 'later') {
              statusTag = 'Later'
              statusCls = 'bg-amber-500/15 text-amber-200 border-amber-500/40'
            } else if (choice?.kind === 'ship') {
              statusTag = 'Staged: Ship'
              statusCls = 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50'
            } else if (!pkt.recommendation.eligible) {
              statusTag = 'Exception'
              statusCls = 'bg-amber-500/15 text-amber-200 border-amber-500/40'
            }

            return (
              <div
                key={pkt.card_key}
                className={`flex items-center gap-2 rounded-xl border p-2 transition-colors ${
                  selected
                    ? 'border-primary/60 bg-primary/10'
                    : 'border-slate-800 bg-surface-panel'
                }`}
                data-testid={`queue-card-${pkt.card_key}`}
              >
                {/* Select Checkbox / Lock Indicator */}
                <button
                  type="button"
                  disabled={!eligible}
                  onClick={() => onToggleCard(pkt.card_key)}
                  aria-label={selected ? `Deselect ${pkt.card_key}` : `Select ${pkt.card_key}`}
                  aria-pressed={selected}
                  className={`flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg border text-sm font-bold ${
                    !eligible
                      ? 'border-slate-800 bg-surface-base text-ink-low opacity-50'
                      : selected
                        ? 'border-primary bg-primary text-black'
                        : 'border-slate-600 bg-surface-raised text-ink-mid'
                  }`}
                  data-testid={`toggle-select-${pkt.card_key}`}
                >
                  {!eligible ? '—' : selected ? '✓' : ''}
                </button>

                {/* Open Proof Details */}
                <button
                  type="button"
                  onClick={() => onOpenCardDetail(pkt.card_key)}
                  className="min-h-[44px] min-w-0 flex-1 text-left py-0.5"
                  data-testid={`open-card-${pkt.card_key}`}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="tinsnips-mono text-xs font-bold text-primary">
                      {pkt.card_key}
                    </span>
                    <span className={`rounded border px-1.5 py-0 text-[10px] font-semibold ${statusCls}`}>
                      {statusTag}
                    </span>
                    {eligible && (
                      <span className="rounded bg-slate-800 px-1.5 py-0 text-[10px] text-ink-mid">
                        → {dest === 'Done' ? 'Done' : 'Prod Wait'}
                      </span>
                    )}
                    {pkt.group_title && (
                      <span className="rounded bg-slate-800/80 px-1.5 py-0 text-[10px] text-ink-low">
                        {pkt.group_title}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-xs font-medium text-ink-high">
                    {pkt.card_title}
                  </p>
                </button>

                {/* Explicit Remove Button when selected, or TinSnips button for exceptions */}
                {selected ? (
                  <button
                    type="button"
                    onClick={() => onToggleCard(pkt.card_key)}
                    className="min-h-[44px] shrink-0 rounded-lg border border-slate-700 bg-surface-raised px-2.5 text-xs font-semibold text-rose-300"
                    data-testid={`remove-card-${pkt.card_key}`}
                  >
                    Remove
                  </button>
                ) : (
                  pkt.snip &&
                  !pkt.recommendation.eligible && (
                    <button
                      type="button"
                      onClick={() => onOpenTinSnips(pkt.card_key)}
                      className="min-h-[44px] shrink-0 rounded-lg border border-amber-400/40 bg-amber-400/10 px-2.5 text-xs font-semibold text-amber-200"
                      data-testid={`snip-jump-${pkt.card_key}`}
                    >
                      Clip
                    </button>
                  )
                )}
              </div>
            )
          })
        )}
      </div>

      {/* Pagination Bar */}
      {totalPages > 1 && (
        <div
          className="flex items-center justify-between gap-2 pt-1"
          data-testid="pagination-bar"
        >
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => onChangePage(safePage - 1)}
            className="min-h-[44px] rounded-xl border border-slate-700 bg-surface-panel px-4 text-xs font-semibold text-ink-high disabled:opacity-40"
            data-testid="page-prev-btn"
          >
            ← Prev
          </button>
          <span className="tinsnips-mono text-xs text-ink-mid" data-testid="page-indicator">
            Page {safePage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => onChangePage(safePage + 1)}
            className="min-h-[44px] rounded-xl border border-slate-700 bg-surface-panel px-4 text-xs font-semibold text-ink-high disabled:opacity-40"
            data-testid="page-next-btn"
          >
            Next →
          </button>
        </div>
      )}

      {/* Sticky Bottom Batch Action Bar */}
      <div className="tinsnips-safe-bottom fixed inset-x-0 bottom-0 z-30 border-t border-slate-800 bg-surface-panel/95 backdrop-blur px-4 pt-2.5">
        <div className="mx-auto flex max-w-[460px] flex-col gap-1.5">
          {selectedKeys.length > 0 && (
            <div className="flex items-center justify-between text-[11px] text-ink-mid">
              <span>
                {selectedDoneCount} → Done · {selectedWaitingCount} → Waiting for Prod Release
              </span>
              <span>Sample simulation</span>
            </div>
          )}
          <div className="flex items-center gap-2">
            {returnStagedKeys.length > 0 && (
              <button
                type="button"
                onClick={onOpenReturnConfirm}
                className="min-h-[48px] shrink-0 rounded-xl border border-rose-500/50 bg-rose-500/15 px-3 text-xs font-bold text-rose-200"
                data-testid="return-changes-action-btn"
              >
                Return ({returnStagedKeys.length})
              </button>
            )}
            <button
              type="button"
              disabled={selectedKeys.length === 0}
              onClick={onOpenBatchConfirm}
              className="min-h-[48px] flex-1 rounded-xl bg-emerald-400 px-4 text-sm font-bold text-black disabled:bg-slate-800 disabled:text-ink-low active:bg-emerald-300"
              data-testid="approve-selected-btn"
            >
              Approve selected ({selectedKeys.length})
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
