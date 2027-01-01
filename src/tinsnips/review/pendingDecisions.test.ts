// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import {
  clearPendingAndAccepted,
  hiddenDecisionIds,
  pendingStoreKey,
  readPendingDecisions,
  reconcileSaved,
  savingSummary,
  withPending,
  writePendingDecisions,
  type PendingDecision,
} from './pendingDecisions'
import type { QueueAnswer } from './types'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
})

const sampleItem = {
  id: 'DEMO-901',
  reviewCycleId: 'cycle',
  packetVersion: 'packet',
  resultVersion: 'first',
  verdictAt: '2026-12-27T10:00:00Z',
  ownerQuestion: null,
  destination: 'Done' as const,
}

const makeApprove = (overrides: Partial<PendingDecision> = {}): PendingDecision => ({
  cardId: 'DEMO-901',
  cardTitle: 'Battery',
  destination: 'Done',
  state: 'saving',
  sample: false,
  snapshotId: 'before',
  purpose: 'single',
  item: sampleItem,
  intent: { selectionOperationId: 'sel-1', approveOperationId: 'app-1' },
  createdAt: 1000,
  ...overrides,
})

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

it('stores open and failed accepts in localStorage with .sample keys while keeping saved and skip marks per tab', () => {
  const open = makeApprove({ sample: true })
  const saved = makeApprove({
    cardId: 'DEMO-902',
    sample: true,
    state: 'saved',
    intent: { selectionOperationId: 'sel-2', approveOperationId: 'app-2' },
    item: { ...sampleItem, id: 'DEMO-902' },
  })
  const skip = makeApprove({
    cardId: 'DEMO-903',
    sample: true,
    action: 'skip',
    destination: 'Skipped',
    intent: { selectionOperationId: 'skip-3', approveOperationId: 'skip-3' },
    item: { ...sampleItem, id: 'DEMO-903' },
  })
  expect(writePendingDecisions(true, [open, saved, skip])).toBe(true)
  expect(localStorage.getItem('tinsnips.pendingDecisions.sample')).toContain('DEMO-901')
  expect(localStorage.getItem('tinsnips.pendingDecisions.sample')).not.toContain('DEMO-902')
  expect(localStorage.getItem('tinsnips.pendingDecisions.sample')).not.toContain('DEMO-903')
  expect(localStorage.getItem('tinsnips.pendingDecisions')).toBeNull()
  expect(sessionStorage.getItem('tinsnips.pendingDecisions.sample')).toContain('DEMO-902')
  expect(sessionStorage.getItem('tinsnips.pendingDecisions.sample')).toContain('DEMO-903')
  expect(readPendingDecisions(true)).toHaveLength(3)
})

it('migrates legacy sessionStorage pendingDecisions and topicRuns once into localStorage', () => {
  const legacyPending = makeApprove({ cardId: 'DEMO-910', item: { ...sampleItem, id: 'DEMO-910' } })
  const legacyRun = {
    id: 'app-run-1',
    topic: 'Checkout',
    snapshotId: 'snap-run',
    purpose: 'topic',
    selectionOperationId: 'sel-run-1',
    createdAt: 2000,
    cards: [{
      id: 'DEMO-911',
      title: 'Receipt',
      line: 'Receipt shown',
      destination: 'Done',
      cardUrl: null,
      liveActionAllowed: true,
      reviewCycleId: 'rc-911',
      packetVersion: 'pkt-911',
    }],
  }
  sessionStorage.setItem(pendingStoreKey(false), JSON.stringify([legacyPending]))
  sessionStorage.setItem('tinsnips.topicRuns', JSON.stringify([legacyRun]))

  const firstRead = readPendingDecisions(false)
  expect(firstRead.map(entry => entry.cardId)).toEqual(['DEMO-910', 'DEMO-911'])
  expect(firstRead.every(entry => entry.sent === true)).toBe(true)
  expect(sessionStorage.getItem(pendingStoreKey(false))).toBeNull()
  expect(sessionStorage.getItem('tinsnips.topicRuns')).toBeNull()
  expect(localStorage.getItem(pendingStoreKey(false))).toContain('DEMO-911')

  localStorage.removeItem(pendingStoreKey(false))
  expect(readPendingDecisions(false)).toEqual([])
})

it('keeps runs without selection identity visible without scheduling replay', () => {
  const cards = [{ ...sampleItem, title: 'Battery' }]
  sessionStorage.setItem('tinsnips.topicRuns', JSON.stringify([
    { id: 'one', cards, snapshotId: 'snap' },
    { id: 'two', cards, selectionOperationId: 'sel' },
  ]))
  expect(hiddenDecisionIds(readPendingDecisions(false), []).has(sampleItem.id)).toBe(false)
  expect(readPendingDecisions(false)).toMatchObject([
    { state: 'failed', error: 'Not saved yet.' },
    { state: 'failed', error: 'Not saved yet.' },
  ])
})

it('keeps an uncertain legacy approval marked as sent across migration', () => {
  const uncertain = makeApprove({ state: 'failed', failureKind: 'uncertain' })
  sessionStorage.setItem(pendingStoreKey(false), JSON.stringify([uncertain]))
  expect(readPendingDecisions(false)).toEqual([{ ...uncertain, sent: true }])
  expect(readPendingDecisions(false)).toEqual([{ ...uncertain, sent: true }])
})

it('survives denied access to both storage objects', () => {
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    vi.spyOn(window, key, 'get').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError') })
  }
  try {
    expect(readPendingDecisions(false)).toEqual([])
    expect(writePendingDecisions(false, [makeApprove()])).toBe(false)
  } finally {
    vi.restoreAllMocks()
  }
})

it('reports storage refusal and keeps open accepts on auth clear', () => {
  const open = makeApprove()
  const failed = makeApprove({
    cardId: 'DEMO-904',
    state: 'failed',
    failureKind: 'changed',
    intent: { selectionOperationId: 'sel-4', approveOperationId: 'app-4' },
    item: { ...sampleItem, id: 'DEMO-904' },
  })
  const origSetItem = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    if (this === localStorage) throw new Error('QuotaExceededError')
    return origSetItem.call(this, k, v)
  })
  expect(writePendingDecisions(false, [open])).toBe(false)
  expect(savingSummary([open], false)).toContain('Keep this page open until this is saved.')

  vi.restoreAllMocks()
  expect(writePendingDecisions(false, [open, failed])).toBe(true)
  sessionStorage.setItem('tinsnips.acceptedToday', JSON.stringify({ day: '2026-12-28', keys: ['DEMO-999'], total: 1, goneIds: [] }))
  clearPendingAndAccepted(false)
  expect(sessionStorage.getItem('tinsnips.acceptedToday')).toBeNull()
  expect(readPendingDecisions(false).map(e => e.cardId)).toEqual(['DEMO-901', 'DEMO-904'])
})

it('formats offline and lost saving summaries without claiming nothing was changed', () => {
  const waiting = makeApprove({ waitingOffline: true })
  const lost = makeApprove({ sent: true, lost: true })
  expect(savingSummary([waiting], true)).toContain('Not sent yet. It goes out when you are online.')
  expect(savingSummary([lost], true)).toContain('No connection. Still checking what was done.')
  expect(savingSummary([lost], true)).not.toContain('Nothing was changed')
})

it('keeps an undelivered reason across tab closure and removes it after delivery', () => {
  const pending = makeApprove({ action: 'send_back', skipNote: 'Keep the line breaks.\nTwo lines.' })
  writePendingDecisions(false, [pending])
  sessionStorage.clear()
  expect(readPendingDecisions(false)).toEqual([pending])
  expect(savingSummary([{ ...pending, deliveringNote: true }], true)).toContain('Adding your reason')
  writePendingDecisions(false, [{ ...pending, state: 'saved', skipNote: null }])
  sessionStorage.clear()
  expect(readPendingDecisions(false)).toEqual([])
})
