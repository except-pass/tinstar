import { expect, it } from 'vitest'
import { reconcileSaved, withPending, type PendingDecision } from './pendingDecisions'
import type { QueueAnswer } from './types'

it('applies a saved skip only to the selection the owner skipped', () => {
  const item = {
    id: 'DEMO-901', reviewCycleId: 'cycle', packetVersion: 'packet', resultVersion: 'first',
    verdictAt: '2026-12-27T10:00:00Z', ownerQuestion: null, destination: 'Done' as const,
  }
  const skip: PendingDecision = {
    cardId: item.id, cardTitle: 'Battery', destination: 'Skipped', action: 'skip', state: 'saved',
    sample: false, snapshotId: 'before', purpose: 'single', item,
    intent: { selectionOperationId: 'skip', approveOperationId: 'skip' },
  }
  const queue = (version: typeof item): QueueAnswer => {
    const card = { ...version, title: 'Battery', line: 'Reserve shown', cardUrl: null, liveActionAllowed: true }
    return {
      snapshotId: 'current', sample: false, liveActionsEnabled: true, liveActionsNotice: null,
      counts: { needs: 0, recommended: 0, gathering: 0 },
      topics: [{ name: 'Battery', cards: [card] }],
      cards: [{
        ...card, topic: 'Battery', group: 'recommended', area: '', preparedTitle: null, readReason: null,
        held: false, evidenceRequested: false, batchEligible: true, poster: null,
      }],
    }
  }
  expect(reconcileSaved([skip], queue(item), true)).toEqual([skip])
  expect(withPending(queue(item), new Set(), [skip]).cards[0]?.group).toBe('skipped')
  const replaced = queue({ ...item, resultVersion: 'second', verdictAt: '2026-12-27T10:01:00Z' })
  expect(reconcileSaved([skip], replaced, true)).toEqual([])
  const refreshing = { ...replaced, refreshing: true }
  expect(withPending(refreshing, new Set(), [skip])).toEqual(refreshing)
})
