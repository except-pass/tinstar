import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { LiveTinSnipsClient } from '../../src/tinsnips/review/liveClient'
import { individualCards } from '../../src/tinsnips/review/queue'
import { readCachedQueue, writeCachedQueue } from '../../src/tinsnips/review/queueCache'
import { readPendingDecisions } from '../../src/tinsnips/review/pendingDecisions'
import { readSnipRequests } from '../../src/tinsnips/review/snipRequests'
import { readTakenOut, takenOutRecord, writeTakenOut } from '../../src/tinsnips/review/takenOut'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { QueueAnswer, QueueCard } from '../../src/tinsnips/review/types'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  localStorage.clear()
})

function apiQueuePayload(overrides: Record<string, unknown> = {}) {
  const base = structuredClone(TINSNIPS_API_FIXTURE_V1.queue)
  const tpl = base.cards.find(c => c.card_key === 'DEMO-202')!
  const cardA = {
    ...structuredClone(tpl),
    card_key: 'DEMO-L31',
    card_title: 'First live card',
    topic: null,
    bucket: 'needs_input' as const,
    eligible: false,
    destination: 'Done' as const,
    packet_version: 'pkt-l31-1',
    review_cycle_id: 'rc-l31',
    text_version: 'txt-l31-1',
    result_version: 'res-l31-1',
    build_revision: 'rev-1',
    record_kind: 'live' as const,
    record_label: null,
    live_action_allowed: true,
    hold: null,
    owner_question: null,
    comment_marks: [],
  }
  return {
    ...base,
    scope: 'live' as const,
    taken_at: '2026-12-27T11:00:00.000Z',
    refreshing: false,
    coverage: { complete: true, expected: 1, read: 1, reason: null },
    live_actions_enabled: true,
    live_actions_notice: null,
    counts: { needs_input: 1, recommended: 0, gathering: 0 },
    topics: [],
    cards: [cardA],
    ...overrides,
  }
}

describe('Part L3 page fixes', () => {
  it('R5: ordinary 403 FORBIDDEN write/read refusal keeps the queue and offers Retry, unlike OWNER_AUTH_REQUIRED', async () => {
    const qPayload = apiQueuePayload()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/tinsnips/queue')) return Response.json({ ok: true, data: qPayload })
      if (url.includes('/api/tinsnips/card/')) {
        const card = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(c => c.packet.card_key === 'DEMO-202')!)
        card.packet.card_key = 'DEMO-L31'
        card.packet.card_title = 'First live card'
        card.packet.packet_version = 'pkt-l31-1'
        card.packet.review_cycle_id = 'rc-l31'
        card.text_version = 'txt-l31-1'
        card.result_version = 'res-l31-1'
        card.record_kind = 'live'
        card.record_label = null
        card.live_actions_enabled = true
        return Response.json({ ok: true, data: card })
      }
      if (url.includes('/api/tinsnips/selection')) {
        return Response.json({ ok: false, error: { code: 'FORBIDDEN', message: 'Live actions are turned off for this device.' } }, { status: 403 })
      }
      return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }, { status: 404 })
    }))

    render(<TinSnipsApp client={new LiveTinSnipsClient('live')} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Individual 1' }))
    expect(await screen.findByText('First live card')).toBeInTheDocument()
    fireEvent.click(screen.getByText('First live card'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Accept card' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))

    expect(await screen.findByText('Live actions are turned off for this device.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to queue' }))
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(readCachedQueue(false)).not.toBeNull()
  })

  it('R6: propagates OWNER_AUTH_REQUIRED through followOperation, prefetch, soundMuted clear, and ignores late in-flight answers', async () => {
    localStorage.setItem('tinsnips.soundMuted', '1')
    const baseQueue = apiQueuePayload({
      cards: [
        { ...apiQueuePayload().cards[0]!, card_key: 'DEMO-L36A', card_title: 'Card 36A', review_cycle_id: 'rc-36a', packet_version: 'pkt-36a' },
        { ...apiQueuePayload().cards[0]!, card_key: 'DEMO-L36B', card_title: 'Card 36B', review_cycle_id: 'rc-36b', packet_version: 'pkt-36b' },
      ],
      counts: { needs_input: 2, recommended: 0, gathering: 0 },
      coverage: { complete: true, expected: 2, read: 2, reason: null },
    })

    let resolveLateCard!: (r: Response) => void
    const lateCardPromise = new Promise<Response>(resolve => { resolveLateCard = resolve })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/tinsnips/queue')) return Response.json({ ok: true, data: baseQueue })
      if (url.includes('/card/DEMO-L36B')) return lateCardPromise
      if (url.includes('/card/DEMO-L36A')) {
        return Response.json({ ok: false, error: { code: 'OWNER_AUTH_REQUIRED', message: 'Login revoked' } }, { status: 403 })
      }
      if (url.includes('/operation/')) {
        return Response.json({ ok: false, error: { code: 'OWNER_AUTH_REQUIRED', message: 'Login revoked' } }, { status: 403 })
      }
      return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }, { status: 404 })
    }))

    // 1. LiveTinSnipsClient.followOperation propagates OWNER_AUTH_REQUIRED directly without wrapping in UnknownOutcome
    const client = new LiveTinSnipsClient('live')
    await expect(client.followOperation('op-auth-check', () => {})).rejects.toMatchObject({ status: 403, code: 'OWNER_AUTH_REQUIRED', message: 'Login revoked' })

    // 2. Prefetch hitting OWNER_AUTH_REQUIRED clears everything + soundMuted and ignores late in-flight card answers
    writeCachedQueue({
      snapshotId: 'snap-cached',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      counts: { needs: 2, recommended: 0, gathering: 0 },
      topics: [],
      cards: [{
        id: 'DEMO-L36A', area: 'Checkout', title: 'Card 36A', preparedTitle: null, group: 'needs_input',
        cardUrl: null, readReason: null, held: false, evidenceRequested: false, destination: 'Done',
        batchEligible: false, poster: null, reviewCycleId: 'rc-36a', packetVersion: 'pkt-36a', liveActionAllowed: true,
      }, {
        id: 'DEMO-L36B', area: 'Checkout', title: 'Card 36B', preparedTitle: null, group: 'needs_input',
        cardUrl: null, readReason: null, held: false, evidenceRequested: false, destination: 'Done',
        batchEligible: false, poster: null, reviewCycleId: 'rc-36b', packetVersion: 'pkt-36b', liveActionAllowed: true,
      }],
    })
    render(<TinSnipsApp client={client} />)

    await waitFor(() => expect(screen.getByText('Login revoked')).toBeInTheDocument())
    expect(localStorage.getItem('tinsnips.soundMuted')).toBeNull()
    expect(readCachedQueue(false)).toBeNull()
    expect(readTakenOut(false)).toEqual({})
    expect(readSnipRequests(false)).toEqual({})
    expect(readPendingDecisions(false)).toEqual([])
    expect(screen.queryByText('Card 36A')).toBeNull()

    // Late in-flight card answer resolving after clear must NOT repopulate UI or cache
    const lateCard = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(c => c.packet.card_key === 'DEMO-202')!)
    lateCard.packet.card_key = 'DEMO-L36B'
    lateCard.packet.card_title = 'Card 36B'
    lateCard.record_kind = 'live'
    lateCard.record_label = null
    resolveLateCard(Response.json({ ok: true, data: lateCard }))
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(screen.queryByText('Card 36B')).toBeNull()
    expect(readCachedQueue(false)).toBeNull()
  })

  it('R15: moves an optimistically skipped taken-out card to the end of Individual immediately', () => {
    const takenTopicCard = {
      id: 'DEMO-L315T',
      title: 'Unticked bulk card',
      line: 'Unticked bulk card',
      destination: 'Done' as const,
      cardUrl: null,
      liveActionAllowed: true,
      reviewCycleId: 'rc-t',
      packetVersion: 'pkt-t',
    }
    const takenSkipped: QueueCard = {
      ...takenOutRecord(takenTopicCard, 'Checkout').row,
      id: 'DEMO-L315T',
      title: 'Unticked bulk card',
      group: 'skipped',
      skipId: 'pending-skip-1',
    }
    const takenActive: QueueCard = {
      ...takenOutRecord({ ...takenTopicCard, id: 'DEMO-L315U', title: 'Unticked unskipped' }, 'Checkout').row,
      id: 'DEMO-L315U',
      title: 'Unticked unskipped',
      group: 'needs_input',
    }
    const regularCard: QueueCard = {
      id: 'DEMO-L315A',
      area: 'Checkout',
      title: 'Regular individual card',
      preparedTitle: null,
      group: 'needs_input',
      cardUrl: null,
      readReason: null,
      held: false,
      evidenceRequested: false,
      destination: 'Done',
      batchEligible: false,
      poster: null,
      reviewCycleId: 'rc-a',
      packetVersion: 'pkt-a',
      liveActionAllowed: true,
      topic: null,
    }
    const serverSkipped: QueueCard = {
      ...regularCard,
      id: 'DEMO-L315S',
      title: 'Server skipped card',
      group: 'skipped',
      skipId: 'srv-skip-1',
    }
    const q: QueueAnswer = {
      snapshotId: 'snap-15',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      counts: { needs: 1, recommended: 0, gathering: 0 },
      topics: [],
      takenOut: [takenSkipped, takenActive],
      cards: [regularCard, serverSkipped],
    }
    writeTakenOut(false, {
      'DEMO-L315T': takenOutRecord(takenTopicCard, 'Checkout'),
    })
    expect(individualCards(q).map(c => c.id)).toEqual([
      'DEMO-L315U',
      'DEMO-L315A',
      'DEMO-L315T',
      'DEMO-L315S',
    ])
  })
})
