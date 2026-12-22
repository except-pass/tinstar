import {
  INITIAL_QUEUE_REPORT,
  INITIAL_SAMPLE_PACKETS,
  SAMPLE_GROUPS,
  SAMPLE_LATER_ARRIVAL_PACKET,
} from './sampleData'
import type { PacketPresentationOverlay } from './presentation'
import type {
  ApprovalRecord,
  BatchSelection,
  CardGroup,
  CardReviewState,
  QueueFilterKey,
  QueueReport,
  ReturnRecord,
  ReviewPacket,
  TinSnipsAdapter,
  TinSnipsWorkspaceState,
} from './types'

interface PrivateTinSnipsBundle {
  packets: ReviewPacket[]
  groups?: CardGroup[]
  queue_report?: QueueReport
  presentationOverlays?: Record<string, PacketPresentationOverlay>
}

function getPrivateBundle(): PrivateTinSnipsBundle | null {
  const g = globalThis as { __TINSNIPS_PRIVATE_DATA__?: PrivateTinSnipsBundle }
  const b = g.__TINSNIPS_PRIVATE_DATA__
  if (!b || !Array.isArray(b.packets) || b.packets.length === 0) return null
  return b
}

function getStorageKey(): string {
  return getPrivateBundle()
    ? 'tinsnips.prototype.sample.v2:private'
    : 'tinsnips.prototype.sample.v2:invented'
}

function buildDefaultCardStates(packets: ReviewPacket[]): Record<string, CardReviewState> {
  const states: Record<string, CardReviewState> = {}
  for (const p of packets) {
    states[p.card_key] = {
      choice: null,
      playback_position_s: 0,
      evidence_request: null,
    }
  }
  return states
}

export function createInitialSampleState(): TinSnipsWorkspaceState {
  const priv = getPrivateBundle()
  const packets = (priv ? priv.packets : INITIAL_SAMPLE_PACKETS).map((p) => structuredClone(p))
  const groups = (priv?.groups ?? SAMPLE_GROUPS).map((g) => ({ ...g }))
  const queueReport = priv?.queue_report
    ? structuredClone(priv.queue_report)
    : structuredClone(INITIAL_QUEUE_REPORT)

  return {
    snapshot_id: queueReport.snapshot_id,
    packets,
    groups,
    queue_report: queueReport,
    selected_keys: [],
    card_states: buildDefaultCardStates(packets),
    presentation_overlays: priv?.presentationOverlays
      ? structuredClone(priv.presentationOverlays)
      : undefined,
    active_filter: 'all',
    search_query: '',
    current_page: 1,
    active_exception_key: packets.find((p) => p.snip && !p.recommendation.eligible)?.card_key ?? packets[0]?.card_key ?? 'DEMO-1',
    last_approval: null,
    last_return: null,
    later_arrival_injected: false,
    notice: null,
  }
}

export function isCardApprovalEligible(
  packet: ReviewPacket,
  cardState: CardReviewState | undefined,
): boolean {
  if (cardState?.revision_review_required) return false
  if (packet.recommendation.action === 'gathering') return false
  if (packet.recommendation.eligible) {
    // If an eligible card was explicitly skipped/returned/waiting, it cannot be batch-approved.
    if (cardState?.choice && cardState.choice.kind !== 'ship') return false
    return true
  }
  // Exception cards are only eligible for batch approval once explicitly staged as Ship.
  return cardState?.choice?.kind === 'ship'
}

export function getCardDestination(packet: ReviewPacket): 'Done' | 'Waiting for Prod Release' {
  return packet.recommendation.destination === 'Waiting for Prod Release'
    ? 'Waiting for Prod Release'
    : 'Done'
}

export function matchesQueueFilter(
  packet: ReviewPacket,
  filter: QueueFilterKey,
  searchQuery: string,
  cardState?: CardReviewState,
): boolean {
  const q = searchQuery.trim().toLowerCase()
  if (q) {
    const hay = `${packet.card_key} ${packet.card_title} ${packet.owner_name} ${packet.group_title ?? ''}`.toLowerCase()
    if (!hay.includes(q)) return false
  }

  switch (filter) {
    case 'all':
      return true
    case 'eligible':
      return isCardApprovalEligible(packet, cardState)
    case 'done':
      return isCardApprovalEligible(packet, cardState) && getCardDestination(packet) === 'Done'
    case 'waiting_prod':
      return (
        isCardApprovalEligible(packet, cardState) &&
        getCardDestination(packet) === 'Waiting for Prod Release'
      )
    case 'exceptions':
      return (
        !packet.recommendation.eligible &&
        packet.recommendation.action !== 'gathering'
      )
    case 'gathering':
      return packet.recommendation.action === 'gathering'
    case 'group_checkout':
      return packet.group_id === 'grp-checkout'
    case 'group_telemetry':
      return packet.group_id === 'grp-telemetry'
    default:
      return true
  }
}

export class SampleTinSnipsAdapter implements TinSnipsAdapter {
  readonly isSample = true

  loadInitialState(): TinSnipsWorkspaceState {
    try {
      const raw = globalThis.localStorage?.getItem(getStorageKey())
      if (!raw) return createInitialSampleState()
      const parsed = JSON.parse(raw) as Partial<TinSnipsWorkspaceState>
      if (!parsed || !Array.isArray(parsed.packets) || !parsed.card_states) {
        return createInitialSampleState()
      }
      const fallback = createInitialSampleState()
      return {
        ...fallback,
        ...parsed,
        presentation_overlays: fallback.presentation_overlays ?? parsed.presentation_overlays,
        selected_keys: Array.isArray(parsed.selected_keys) ? parsed.selected_keys : [],
      }
    } catch {
      return createInitialSampleState()
    }
  }

  persistState(state: TinSnipsWorkspaceState): void {
    try {
      globalThis.localStorage?.setItem(getStorageKey(), JSON.stringify(state))
    } catch {
      // Ignore storage quota errors in prototype mode.
    }
  }

  resetSample(): TinSnipsWorkspaceState {
    const fresh = createInitialSampleState()
    this.persistState(fresh)
    return fresh
  }

  simulateBatchApprove(
    state: TinSnipsWorkspaceState,
    selection: BatchSelection,
  ): { nextState: TinSnipsWorkspaceState; record: ApprovalRecord } {
    const now = new Date().toISOString()
    const packetMap = new Map(state.packets.map((p) => [p.card_key, p]))
    const useMixed = Boolean(selection.simulate_mixed_outcomes) && selection.items.length >= 2
    const skipIdx = useMixed ? selection.items.length - 2 : -1
    const failIdx = useMixed ? selection.items.length - 1 : -1

    const items = selection.items.map((item, idx) => {
      const pkt = packetMap.get(item.card_key)
      const st = state.card_states[item.card_key]
      const stillEligible = pkt ? isCardApprovalEligible(pkt, st) : false

      if (!stillEligible || idx === skipIdx) {
        return {
          card_key: item.card_key,
          destination: item.destination,
          result: 'skipped' as const,
          reason:
            idx === skipIdx
              ? 'Skipped at revalidation: card build/evidence changed since selection'
              : 'Card no longer eligible at simulated confirmation',
          receipt: `sim-skipped-${item.card_key.toLowerCase()}`,
          read_back_at: now,
        }
      }

      if (idx === failIdx) {
        return {
          card_key: item.card_key,
          destination: item.destination,
          result: 'failed' as const,
          reason: 'Simulated transition error: upstream check timed out — card kept in queue',
          receipt: `sim-failed-${item.card_key.toLowerCase()}`,
          read_back_at: now,
        }
      }

      return {
        card_key: item.card_key,
        destination: item.destination,
        result: 'accepted' as const,
        reason: `Simulated move to ${item.destination} (no real card changed)`,
        receipt: `sim-rcpt-${item.card_key.toLowerCase()}`,
        read_back_at: now,
      }
    })

    const record: ApprovalRecord = {
      operation_id: `sim-op-${Date.now()}`,
      selection_id: selection.selection_id,
      approved_by: 'Sample Owner (Simulation)',
      approved_at: now,
      simulated: true,
      items,
    }

    const acceptedSet = new Set(
      items.filter((i) => i.result === 'accepted').map((i) => i.card_key),
    )
    const skippedChangedSet = new Set(
      items.filter((i) => i.result === 'skipped').map((i) => i.card_key),
    )
    const failedSet = new Set(
      items.filter((i) => i.result === 'failed').map((i) => i.card_key),
    )

    // Accepted cards leave the active sample queue until Reset sample; skipped/failed stay for review.
    const nextPackets = state.packets
      .filter((p) => !acceptedSet.has(p.card_key))
      .map((p) => {
        if (skippedChangedSet.has(p.card_key)) {
          return {
            ...p,
            packet_version: `${p.packet_version}-changed`,
            recommendation: {
              ...p.recommendation,
              eligible: false,
              action: 'needs_owner' as const,
              blockers: ['Card changed after selection — skipped in last batch'],
              remaining_question: 'Evidence changed while staged; review updated packet.',
            },
          }
        }
        return p
      })

    const nextSelected = state.selected_keys.filter(
      (k) => !acceptedSet.has(k) && !skippedChangedSet.has(k),
    )

    const nextCardStates = { ...state.card_states }
    for (const key of acceptedSet) {
      delete nextCardStates[key]
    }
    for (const key of skippedChangedSet) {
      if (nextCardStates[key]) {
        nextCardStates[key] = { ...nextCardStates[key], choice: null }
      }
    }

    const nextActiveException =
      state.active_exception_key && !acceptedSet.has(state.active_exception_key)
        ? state.active_exception_key
        : (nextPackets.find((p) => p.snip && !p.recommendation.eligible)?.card_key ?? null)

    const summaryParts = [`${acceptedSet.size} approved`]
    if (skippedChangedSet.size > 0) summaryParts.push(`${skippedChangedSet.size} skipped (changed)`)
    if (failedSet.size > 0) summaryParts.push(`${failedSet.size} failed`)

    const nextState: TinSnipsWorkspaceState = {
      ...state,
      packets: nextPackets,
      selected_keys: nextSelected,
      card_states: nextCardStates,
      active_exception_key: nextActiveException,
      queue_report: {
        ...state.queue_report,
        coverage: {
          ...state.queue_report.coverage,
          expected: nextPackets.length,
          read: nextPackets.length,
        },
        counts: {
          ...state.queue_report.counts,
          found: nextPackets.length,
        },
      },
      last_approval: record,
      notice: `Simulated batch finished (${summaryParts.join(', ')}). Nothing was changed on any real card.`,
    }
    this.persistState(nextState)
    return { nextState, record }
  }

  simulateReturnChanges(
    state: TinSnipsWorkspaceState,
    cardKeys: string[],
  ): { nextState: TinSnipsWorkspaceState; record: ReturnRecord } {
    const now = new Date().toISOString()
    const items = cardKeys.map((key) => {
      const choice = state.card_states[key]?.choice
      const reason = choice?.kind === 'request_changes' ? choice.reason : 'Returned by owner'
      return {
        card_key: key,
        reason,
        receipt: `sim-return-${key.toLowerCase()}`,
      }
    })

    const record: ReturnRecord = {
      operation_id: `sim-ret-${Date.now()}`,
      submitted_at: now,
      simulated: true,
      items,
    }

    const returnedSet = new Set(cardKeys)
    const nextPackets = state.packets.filter((p) => !returnedSet.has(p.card_key))
    const nextCardStates = { ...state.card_states }
    for (const key of cardKeys) {
      delete nextCardStates[key]
    }
    const nextActiveException =
      state.active_exception_key && !returnedSet.has(state.active_exception_key)
        ? state.active_exception_key
        : (nextPackets.find((p) => p.snip && !p.recommendation.eligible)?.card_key ?? null)

    const nextState: TinSnipsWorkspaceState = {
      ...state,
      packets: nextPackets,
      selected_keys: state.selected_keys.filter((k) => !returnedSet.has(k)),
      card_states: nextCardStates,
      active_exception_key: nextActiveException,
      last_return: record,
      notice: `Simulated return sent for ${items.length} card${items.length === 1 ? '' : 's'} (removed from active queue). No real card was modified.`,
    }
    this.persistState(nextState)
    return { nextState, record }
  }

  simulateEvidenceOutcome(
    state: TinSnipsWorkspaceState,
    cardKey: string,
    outcome: 'answered' | 'blocked',
  ): TinSnipsWorkspaceState {
    const now = new Date().toISOString()
    const nextPackets = state.packets.map((pkt) => {
      if (pkt.card_key !== cardKey) return pkt

      if (outcome === 'answered') {
        const updatedSnip = pkt.sample_resolved_snip ? structuredClone(pkt.sample_resolved_snip) : pkt.snip
        return {
          ...pkt,
          packet_version: `${pkt.packet_version}-r2`,
          build: { ...pkt.build, replaced_revision: null },
          evidence: [
            ...pkt.evidence,
            {
              evidence_id: `ev-${cardKey.toLowerCase()}-refresh`,
              criterion_ids: pkt.recommendation.unmet_criterion_ids.length
                ? pkt.recommendation.unmet_criterion_ids
                : ['AC-01'],
              source: { kind: 'inspector-refresh', id: `refresh-${Date.now()}`, url: null },
              captured_at: now,
              environment: 'Demo Lab A',
              role: 'Inspector Runner',
              build_revision: pkt.build.revision,
              reported_by: 'Inspector',
              access: 'available' as const,
              media: updatedSnip
                ? [{ kind: 'video' as const, url: updatedSnip.media_url, caption: 'New requested proof captured' }]
                : [],
            },
          ],
          findings: pkt.findings.map((f) => ({
            ...f,
            state: 'pass' as const,
            checked_at: now,
            note: 'Inspector captured requested proof and verified pass.',
          })),
          recommendation: {
            ...pkt.recommendation,
            action: 'accept' as const,
            eligible: true,
            blockers: [],
            remaining_question: 'New proof arrived from Inspector — ready to review or Ship.',
            unmet_criterion_ids: [],
          },
          snip: updatedSnip,
        }
      }

      return {
        ...pkt,
        findings: pkt.findings.map((f) =>
          f.state === 'pass'
            ? f
            : {
                ...f,
                state: 'blocked' as const,
                checked_at: now,
                note: 'Sample blocker: Demo Lab Phone #2 offline; manual capture needed.',
              },
        ),
        recommendation: {
          ...pkt.recommendation,
          eligible: false,
          blockers: ['Lab device offline; manual capture needed'],
          remaining_question: 'Inspector hit a blocker: Lab device offline. Request changes or hold Later?',
        },
      }
    })

    const prevCardState = state.card_states[cardKey] ?? {
      choice: null,
      playback_position_s: 0,
      evidence_request: null,
    }
    const prevReq = prevCardState.evidence_request
    const nextCardStates: Record<string, CardReviewState> = {
      ...state.card_states,
      [cardKey]: {
        ...prevCardState,
        choice: null,
        playback_position_s: 0,
        evidence_request: prevReq
          ? {
              ...prevReq,
              state: outcome,
              result:
                outcome === 'answered'
                  ? { evidence_ids: [`ev-${cardKey.toLowerCase()}-refresh`], blocker: null }
                  : { evidence_ids: [], blocker: 'Lab device offline; manual capture needed' },
            }
          : null,
      },
    }

    const nextState: TinSnipsWorkspaceState = {
      ...state,
      packets: nextPackets,
      card_states: nextCardStates,
      active_exception_key: cardKey,
      notice:
        outcome === 'answered'
          ? `${cardKey} returned with new proof from Inspector.`
          : `${cardKey} returned with a clear blocker: Lab device offline.`,
    }
    this.persistState(nextState)
    return nextState
  }

  simulateLaterArrival(state: TinSnipsWorkspaceState): TinSnipsWorkspaceState {
    if (state.later_arrival_injected) return state
    const arrival = structuredClone(SAMPLE_LATER_ARRIVAL_PACKET)
    const nextState: TinSnipsWorkspaceState = {
      ...state,
      packets: [...state.packets, arrival],
      card_states: {
        ...state.card_states,
        [arrival.card_key]: {
          choice: null,
          playback_position_s: 0,
          evidence_request: null,
        },
      },
      queue_report: {
        ...state.queue_report,
        coverage: {
          ...state.queue_report.coverage,
          expected: state.queue_report.coverage.expected + 1,
          read: state.queue_report.coverage.read + 1,
        },
        counts: {
          ...state.queue_report.counts,
          found: state.queue_report.counts.found + 1,
        },
      },
      // IMPORTANT: Later arrivals are NEVER silently added to selected_keys!
      later_arrival_injected: true,
      notice: `${arrival.card_key} arrived after snapshot — not added to your selection.`,
    }
    this.persistState(nextState)
    return nextState
  }

  simulateRevisionChange(state: TinSnipsWorkspaceState, cardKey: string): TinSnipsWorkspaceState {
    const target = state.packets.find((p) => p.card_key === cardKey)
    if (!target) return state

    const prevVersion = target.packet_version
    const nextVersion = `${prevVersion}-r${Date.now().toString().slice(-3)}`
    const nextBuildRev = `${target.build.revision}.1`

    const nextPackets = state.packets.map((pkt) =>
      pkt.card_key === cardKey
        ? {
            ...pkt,
            packet_version: nextVersion,
            build: {
              ...pkt.build,
              replaced_revision: pkt.build.revision,
              revision: nextBuildRev,
            },
          }
        : pkt,
    )

    const prevCardState = state.card_states[cardKey] ?? {
      choice: null,
      playback_position_s: 0,
      evidence_request: null,
    }

    const nextState: TinSnipsWorkspaceState = {
      ...state,
      packets: nextPackets,
      selected_keys: state.selected_keys.filter((k) => k !== cardKey),
      card_states: {
        ...state.card_states,
        [cardKey]: {
          ...prevCardState,
          choice: prevCardState.choice?.kind === 'ship' ? null : prevCardState.choice,
          revision_review_required: {
            previous_version: prevVersion,
            current_version: nextVersion,
          },
        },
      },
      notice: `${cardKey} updated (${prevVersion} → ${nextVersion}) — review updated proof before submission.`,
    }
    this.persistState(nextState)
    return nextState
  }
}
