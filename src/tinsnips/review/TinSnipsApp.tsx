import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { LIVE_ACTIONS_OFF_MESSAGE } from '../../shared/tinsnipsApi'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveProgress, type TinSnipsClient } from './client'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { Icon } from './icons'
import { errorMessage, newOperationId } from './operationId'
import { PendingStatus } from './PendingStatus'
import {
  acceptedVersionKey,
  clearPendingAndAccepted,
  completeList,
  failedDecisions,
  hiddenDecisionIds,
  readAcceptedToday,
  readPendingDecisions,
  readSessionTotal,
  reconcileSaved,
  recordAcceptedToday,
  recordSessionGone,
  recordSessionTotal,
  savingDecisions,
  savingSummary,
  selectionVersion,
  withPending,
  writePendingDecisions,
  type PendingAction,
  type PendingDecision,
} from './pendingDecisions'
import { ContextAnchor } from './links'
import { QueueView, type FailedSaveNotice, type QueueTab } from './QueueView'
import { bulkGroups, cardDisplayTitle, individualCards, needsInput, preparingCards, recommended, refreshFlow, reviewFlow } from './queue'
import { clearCachedQueue, readCachedQueue, writeCachedQueue } from './queueCache'
import { clearReturnState, loadReturnState, readingPlace, saveReturnState } from './returnState'
import {
  clearSnipRequests,
  readSnipRequests,
  snipEntryFromCard,
  snipEntryFromTopic,
  stillSnipRequested,
  withSnipRequests,
  writeSnipRequests,
  type SnipRequestEntry,
} from './snipRequests'
import { TestRecordsBand } from './TestRecordsBand'
import { SkipSheet } from './SkipSheet'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard, TopicGroup } from './types'
import { clearTakenOut, readTakenOut, stillTakenOut, takenOutDetail, takenOutRecord, topicCard, withTakenOut, writeTakenOut, type TakenOut } from './takenOut'
import { clearTopicRuns, forgetRun, runActive, storedRuns, storeRun, type TopicRun } from './topicRuns'
import { useTapGuard } from './tapGuard'
import './tinsnips.css'

const RETRY_MS = 30_000
const PREPARING_POLL_MS = 5_000
const REFRESHING_POLL_MS = 2_000
const IDLE_POLL_MS = 60_000
const LIST_NOT_REFRESHED = 'Could not refresh the list.'
const ACCEPT_LOCK_MS = 650
export const MISSING_OPERATION_GRACE_MS = 30_000
const RETRY_MISSING_POLL_MS = 1500
const cardOpenInAnswer = (answer: QueueAnswer, cardId: string) =>
  answer.cards.some(card => card.id === cardId) || answer.topics.some(group => group.cards.some(card => card.id === cardId))
const topicFreezeReady = (answer: QueueAnswer | null, group: TopicGroup) =>
  Boolean(answer && !answer.refreshing && !answer.topicsReading && !group.reading && group.cards.length > 0)

function approvalIds(): ApproveIntent {
  return { selectionOperationId: newOperationId(), approveOperationId: newOperationId() }
}

const approvalItem = (card: QueueCard | TopicCard | CardDetail) => ({
  resultVersion: card.resultVersion,
  textVersion: card.textVersion,
  commentMarks: card.commentMarks ?? [],
  id: card.id,
  packetVersion: card.packetVersion!,
  destination: card.destination,
  verdictAt: card.verdictAt ?? null,
  ownerQuestion: card.ownerQuestion ?? null,
})

const revision = (card: CardDetail) => card.revision ?? card.packetVersion

function versionsDiffer(queueCard: QueueCard | null, detail: CardDetail | null): boolean {
  if (!queueCard?.packetVersion || !detail) return false
  return selectionVersion(detail) !== selectionVersion({ ...queueCard, reviewCycleId: queueCard.reviewCycleId ?? detail.reviewCycleId })
}

const isUnreadFailureReason = (reason?: string | null) =>
  Boolean(reason && /^The card could not be (?:read|checked)\b/.test(reason))

function cardMissing(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'status' in err && (err as { status?: number }).status === 404)
}

const acceptedKey = acceptedVersionKey

type SendBackDrafts = Record<string, { packetVersion: string; note: string }>
const draftKey = (sample: boolean) => sample ? 'tinsnips.sendBackDraft.sample' : 'tinsnips.sendBackDraft'
const tabStoreKey = (sample: boolean) => sample ? 'tinsnips.tab.sample' : 'tinsnips.tab'
const sentBackShownKey = (sample: boolean) => sample ? 'tinsnips.sentBackShown.sample' : 'tinsnips.sentBackShown'
const bulkVisitKey = (sample: boolean) => sample ? 'tinsnips.bulkComplete.sample' : 'tinsnips.bulkComplete'

function isReloadNavigation(): boolean {
  try {
    const nav = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
      ? (performance.getEntriesByType('navigation')[0] as { type?: string } | undefined)
      : undefined
    return nav?.type === 'reload'
  } catch {
    return false
  }
}

function readAcceptedThisVisit(sample: boolean): boolean {
  try {
    if (!isReloadNavigation()) {
      sessionStorage.removeItem(bulkVisitKey(sample))
      return false
    }
    return sessionStorage.getItem(bulkVisitKey(sample)) === '1'
  } catch {
    return false
  }
}

function writeAcceptedThisVisit(sample: boolean, value: boolean) {
  try {
    if (value) sessionStorage.setItem(bulkVisitKey(sample), '1')
    else sessionStorage.removeItem(bulkVisitKey(sample))
  } catch { /* Keeps visit state in memory if storage is unavailable. */ }
}

function readSavedTab(sample: boolean): QueueTab {
  try {
    const raw = sessionStorage.getItem(tabStoreKey(sample))
    return raw === 'single' || raw === 'prep' ? raw : 'bulk'
  } catch {
    return 'bulk'
  }
}

function claimSentBackNotice(sample: boolean, key: string): boolean {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(sentBackShownKey(sample)) ?? '[]')
    const list = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
    if (list.includes(key)) return false
    const next = [...list.slice(-49), key]
    sessionStorage.setItem(sentBackShownKey(sample), JSON.stringify(next))
    return true
  } catch {
    return true
  }
}

function readDrafts(sample: boolean): SendBackDrafts {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(draftKey(sample)) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed as SendBackDrafts : {}
  } catch {
    return {}
  }
}

function writeDrafts(sample: boolean, drafts: SendBackDrafts) {
  try {
    if (Object.keys(drafts).length === 0) localStorage.removeItem(draftKey(sample))
    else localStorage.setItem(draftKey(sample), JSON.stringify(drafts))
  } catch { /* Keeps the draft in memory if storage is unavailable. */ }
}

type Message = { id: string; text: string; persistent: boolean }

function MessageLine({ line, dismiss }: { line: Message; dismiss: (line: Message) => void }) {
  useEffect(() => {
    if (line.persistent) return
    const timer = setTimeout(() => dismiss(line), 4500)
    return () => clearTimeout(timer)
  }, [line, dismiss])

  return (
    <div role="status">
      {line.text}
      {line.persistent && <button type="button" onClick={() => dismiss(line)}>Close</button>}
    </div>
  )
}

export function TinSnipsApp({ client }: { client: TinSnipsClient }) {
  const [queue, setQueue] = useState<QueueAnswer | null>(() => readCachedQueue(client.sample))
  const [taken, setTaken] = useState<TakenOut>(() => readTakenOut(client.sample))
  const takenRef = useRef(taken)
  const [snipRequests, setSnipRequests] = useState<Record<string, SnipRequestEntry>>(() => readSnipRequests(client.sample))
  const snipRef = useRef(snipRequests)
  const snipsInFlight = useRef(new Set<string>())
  const [failedSnips, setFailedSnips] = useState<Record<string, SnipRequestEntry>>({})
  const [acceptedToday, setAcceptedToday] = useState<string[]>(() => readAcceptedToday(client.sample))
  const acceptedRef = useRef(acceptedToday)
  const [sessionTotal, setSessionTotal] = useState<number>(() => readSessionTotal(client.sample))
  useEffect(() => {
    setSessionTotal(readSessionTotal(client.sample))
  }, [client])
  const updateSessionTotal = useCallback((total: number) => {
    const next = recordSessionTotal(client.sample, total)
    setSessionTotal(prev => Math.max(prev, next))
  }, [client.sample])
  const [acceptedThisVisit, setAcceptedThisVisit] = useState(() => readAcceptedThisVisit(client.sample))
  const updateAcceptedThisVisit = useCallback((value: boolean) => {
    setAcceptedThisVisit(value)
    writeAcceptedThisVisit(client.sample, value)
  }, [client.sample])
  const [readingCount, setReadingCount] = useState<number | null>(null)
  const initialRead = useRef<TinSnipsClient | null>(null)
  const [queueError, setQueueError] = useState<string | null>(null)
  const [cardError, setCardError] = useState<string | null>(null)
  const [skipError, setSkipError] = useState<string | null>(null)
  const [tab, setTab] = useState<QueueTab>(() => readSavedTab(client.sample))
  const selectTab = useCallback((next: QueueTab) => {
    setTab(next)
    try { sessionStorage.setItem(tabStoreKey(client.sample), next) } catch {}
  }, [client.sample])
  const [openTopic, setOpenTopic] = useState<string | null | undefined>(undefined)
  const [frozenOpenTopic, setFrozenOpenTopic] = useState<{ topic: string; ids: Set<string> } | null>(null)
  const touchedTopicsRef = useRef(new Set<string>())
  const topicOrderRef = useRef<string[]>([])
  const [topicTicks, setTopicTicks] = useState<Record<string, Record<string, boolean>>>({})
  const [acceptLocked, setAcceptLocked] = useState(false)
  const [clipSessionStarted, setClipSessionStarted] = useState(false)
  const [soundMuted, setSoundMuted] = useState<boolean>(() => {
    try { return localStorage.getItem('tinsnips.soundMuted') === '1' } catch { return false }
  })
  const updateSoundMuted = (muted: boolean) => {
    setSoundMuted(muted)
    try { localStorage.setItem('tinsnips.soundMuted', muted ? '1' : '0') } catch {}
  }
  const lockedUntilRef = useRef(0)
  const lockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [flow, setFlow] = useState<QueueCard[]>([])
  const [pos, setPos] = useState(0)
  const [loaded, setLoaded] = useState<CardDetail | null>(null)
  const [skipOpen, setSkipOpen] = useState(false)
  const [topicRuns, setTopicRuns] = useState<TopicRun[]>([])
  const [messages, setMessages] = useState<Message[]>([])
  const addMessage = useCallback((text: string, persistent = false) => {
    const line = { id: crypto.randomUUID(), text, persistent }
    setMessages(lines => [...lines, line])
  }, [])
  const dismiss = useCallback((line: Message) => setMessages(lines => lines.filter(item => item !== line)), [])
  const [stagedApproval, setStagedApproval] = useState(false)
  const [restore, setRestore] = useState<PlaybackSnapshot | null>(null)
  const [changedMeanwhile, setChangedMeanwhile] = useState(false)
  const shownDetail = useRef<CardDetail | null>(null)
  /** Says whether another revision of the same card was on the page until now. */
  const setDetail = (card: CardDetail | null) => {
    const shown = shownDetail.current
    shownDetail.current = card
    setLoaded(card)
    const replaced = Boolean(card && shown?.id === card.id && revision(shown) !== revision(card))
    if (replaced) setStagedApproval(false)
    return replaced
  }
  const skipping: string[] = []
  const [drafts, setDrafts] = useState<SendBackDrafts>(() => readDrafts(client.sample))
  const draftFor = (cardId: string, packetVersion: string) => {
    const item = drafts[cardId]
    return item && item.packetVersion === packetVersion ? item.note : ''
  }
  const saveDraft = (cardId: string, packetVersion: string, note: string) => {
    setDrafts(prev => {
      const next = note
        ? { ...prev, [cardId]: { packetVersion, note } }
        : Object.fromEntries(Object.entries(prev).filter(([k]) => k !== cardId))
      writeDrafts(client.sample, next)
      return next
    })
  }
  const clearDraft = (cardId: string) => {
    setDrafts(prev => {
      if (!prev[cardId]) return prev
      const { [cardId]: _gone, ...rest } = prev
      writeDrafts(client.sample, rest)
      return rest
    })
  }
  const [pending, setPending] = useState<PendingDecision[]>(() => readPendingDecisions(client.sample))
  useEffect(() => {
    const goneIds = pending.filter(entry => entry.state === 'failed' && entry.failureKind === 'gone').map(entry => entry.cardId)
    if (!goneIds.length) return
    setSessionTotal(recordSessionGone(client.sample, goneIds))
  }, [pending, client.sample])
  const navigation = useRef(0)
  const [persisted, setPersisted] = useState(true)
  const pendingRef = useRef(pending)
  const updatePending = (change: (current: PendingDecision[]) => PendingDecision[]) => {
    const next = change(pendingRef.current)
    pendingRef.current = next
    setPersisted(writePendingDecisions(client.sample, next))
    setPending(next)
  }
  const replacePendingEntry = (entry: PendingDecision, next: PendingDecision | null) =>
    updatePending(list => list.flatMap(item => item === entry || (item.cardId === entry.cardId && item.intent.approveOperationId === entry.intent.approveOperationId) ? next ?? [] : item))

  const markAccepted = (keys: string[]) => {
    if (!keys.length) return
    const next = recordAcceptedToday(client.sample, acceptedRef.current, keys)
    acceptedRef.current = next
    setAcceptedToday(next)
    updateAcceptedThisVisit(true)
  }

  const updateSnips = (change: (current: Record<string, SnipRequestEntry>) => Record<string, SnipRequestEntry>) => {
    const next = change(snipRef.current)
    if (JSON.stringify(next) === JSON.stringify(snipRef.current)) return
    snipRef.current = next
    writeSnipRequests(client.sample, next)
    setSnipRequests(next)
  }

  const currentHiddenIds = () => {
    const activeRunCards = new Set(topicRunsRef.current.filter(runActive).flatMap(run => run.cards.map(card => card.id)))
    for (const entry of pendingRef.current) {
      if (entry.purpose !== 'single' && entry.state === 'failed' && entry.failureKind !== 'changed' && entry.failureKind !== 'gone') activeRunCards.add(entry.cardId)
    }
    return hiddenDecisionIds(pendingRef.current, reviewRef.current.skipping, activeRunCards)
  }

  const [changedRefused, setChangedRefused] = useState<Record<string, number>>({})
  const changedRefusedRef = useRef<Record<string, number>>({})
  const queueRef = useRef<QueueAnswer | null>(null)
  queueRef.current = queue
  const authGen = useRef(0)
  const markChangedRefused = useCallback((cardIds: string[], recordedAt?: string | null) => {
    if (!cardIds.length) return
    const recordedMs = recordedAt ? Date.parse(recordedAt) : Number.NaN
    const queueMs = queueRef.current?.takenAt ? Date.parse(queueRef.current.takenAt) : Number.NaN
    const afterMs = Number.isFinite(recordedMs) ? recordedMs : (Number.isFinite(queueMs) ? queueMs : Date.now())
    const next = { ...changedRefusedRef.current }
    for (const cardId of cardIds) next[cardId] = Math.max(next[cardId] ?? 0, afterMs)
    changedRefusedRef.current = next
    setChangedRefused(next)
  }, [])

  const startDecision = (ids: string[], decision?: PendingDecision) => {
    const hidden = currentHiddenIds()
    if (ids.some(id => hidden.has(id))) return false
    const idSet = new Set(ids)
    const hasReplaced = failedDecisions(pendingRef.current).some(entry => idSet.has(entry.cardId))
    if (!decision && !hasReplaced) return true
    updatePending(list => {
      const kept = list.filter(entry => !(idSet.has(entry.cardId) && entry.state === 'failed'))
      return decision ? [...kept, decision] : kept
    })
    return true
  }
  const inFlightApprovals = useRef(new Set<string>())
  const [savedReceipts, setSavedReceipts] = useState<Array<{ id: string; text: string }>>([])
  const [finished, setFinished] = useState<{ navigation?: number; text?: string } | null>(null)
  const [restoring, setRestoring] = useState<string[]>([])
  const restoringCardIds = useRef(new Set<string>())
  /** Restored on the server, but not yet seen in a new list. */
  const awaitingList = useRef(new Set<string>())
  const current = flow[pos] ?? null
  const skipBusy = Boolean(current && skipping.includes(current.id))
  const modalBusy = skipBusy
  const reviewRef = useRef({ card: current, flow, skipping, skipOpen, finished })
  reviewRef.current = { card: current, flow, skipping, skipOpen, finished }
  const topicRunsRef = useRef(topicRuns)
  topicRunsRef.current = topicRuns
  const leavingHistory = useRef(false)
  const hiddenIds = useMemo(() => {
    const extra = new Set(topicRuns.filter(runActive).flatMap(run => run.cards.map(card => card.id)))
    for (const entry of pending) {
      if (entry.purpose !== 'single' && entry.state === 'failed' && entry.failureKind !== 'changed' && entry.failureKind !== 'gone') extra.add(entry.cardId)
    }
    return hiddenDecisionIds(pending, skipping, extra)
  }, [pending, skipping, topicRuns])

  const liveQueue = useMemo(() => {
    if (!queue) return null
    const rawMerged = withPending(withTakenOut(withSnipRequests(queue, snipRequests), taken), hiddenIds, pending)
    const changedSet = new Set(Object.keys(changedRefused))
    const mergedCards = changedSet.size === 0
      ? rawMerged.cards
      : rawMerged.cards.filter(card => !changedSet.has(card.id))
    const mergedTopics = changedSet.size === 0
      ? rawMerged.topics
      : rawMerged.topics.map(group => ({
        ...group,
        cards: group.cards.filter(card => !changedSet.has(card.id)),
      })).filter(group => group.cards.length > 0 || Boolean(group.reading))
    const merged = changedSet.size === 0 ? rawMerged : {
      ...rawMerged,
      cards: mergedCards,
      topics: mergedTopics,
      counts: {
        ...rawMerged.counts,
        needs: needsInput(mergedCards).length,
        recommended: recommended(mergedCards).length,
        gathering: mergedCards.filter(card => !card.topic && card.group === 'gathering').length,
      },
    }
    if (!merged.topics.length && !frozenOpenTopic) return merged
    const seen = topicOrderRef.current
    const orderedNames = [...seen, ...merged.topics.map(group => group.name).filter(name => !seen.includes(name))]
    const filteredTopics = orderedNames.flatMap(name => {
      const group = merged.topics.find(item => item.name === name)
      if (!group) return []
      if (frozenOpenTopic && frozenOpenTopic.topic === group.name && frozenOpenTopic.ids.size > 0) {
        const visibleCards = group.cards.filter(card => frozenOpenTopic.ids.has(card.id))
        return visibleCards.length ? [{ ...group, cards: visibleCards }] : []
      }
      return [group]
    })
    const filteredCards = frozenOpenTopic && frozenOpenTopic.ids.size > 0
      ? merged.cards.filter(card => card.topic !== frozenOpenTopic.topic || frozenOpenTopic.ids.has(card.id))
      : merged.cards
    return { ...merged, cards: filteredCards, topics: filteredTopics }
  }, [queue, snipRequests, taken, hiddenIds, pending, frozenOpenTopic, changedRefused])

  const fromTopic = Boolean(current && taken[current.id])
  const currentTopicCard = fromTopic ? topicCard(queue, current?.id) : undefined
  const savedLine = current ? (taken[current.id]?.line ?? snipRequests[current.id]?.line ?? current.line ?? undefined) : undefined
  const detail = useMemo(() => loaded && currentTopicCard?.id === loaded.id ? takenOutDetail(loaded, currentTopicCard)
    : loaded && savedLine && loaded.id === current?.id ? { ...loaded, line: savedLine, title: savedLine, preparedTitle: null } : loaded, [loaded, currentTopicCard, savedLine, current?.id])
  const rereadNotice = !fromTopic || currentTopicCard ? null
    : queue?.topicUnread?.some(card => card.id === current?.id) ? 'This card could not be read just now. The page tries again.'
    : 'This card is being read again.'
  const cardActions = (card: QueueCard | CardDetail | null) => {
    if (!liveQueue || (card && hiddenIds.has(card.id))) return false
    if (card && restoringCardIds.current.has(card.id)) return false
    if (liveQueue.sample) return true
    if (!liveQueue.liveActionsEnabled) return false
    if (!card) return false
    const queued = liveQueue.cards.find(item => item.id === card.id)
    return queued?.liveActionAllowed !== false
  }
  const actionsEnabled = current?.group !== 'skipped' && (!fromTopic || Boolean(currentTopicCard)) && cardActions(current)
  const detailReady = Boolean(detail && current && detail.id === current.id)
  const movedOn = useRef(false)
  const approveTap = useTapGuard()
  /** For the cards behind a list that Take out has just closed. */
  const behindListTap = useTapGuard()
  useEffect(() => {
    if (!detailReady || !movedOn.current) return
    movedOn.current = false
    approveTap.changed()
  }, [detailReady, current?.id])
  const runsUnderWay = useRef(new Set<string>())
  const versionReloadFor = useRef<string | null>(null)
  const restored = useRef(false)
  const returning = useRef<ReturnType<typeof loadReturnState>>(null)
  const reopenAt = useRef<ReturnType<typeof loadReturnState>>(null)
  const onRestoreUsed = useCallback(() => setRestore(null), [])
  const detailCache = useRef(new Map<string, CardDetail>())
  const cardLoads = useRef(new Map<string, Promise<CardAnswer>>())
  const prefetched = useRef(new Set<string>())

  useEffect(() => () => {
    if (lockTimerRef.current) clearTimeout(lockTimerRef.current)
  }, [])

  const fetchCard = (cardId: string, fresh = false) => {
    const running = cardLoads.current.get(cardId)
    if (running && !fresh) return running
    const pendingLoad = (fresh ? client.loadCard(cardId, true) : client.loadCard(cardId)).finally(() => {
      if (cardLoads.current.get(cardId) === pendingLoad) cardLoads.current.delete(cardId)
    })
    cardLoads.current.set(cardId, pendingLoad)
    return pendingLoad
  }
  const forgetCard = (cardId: string) => {
    detailCache.current.delete(cardId)
    cardLoads.current.delete(cardId)
  }

  const updateTaken = (change: (taken: TakenOut) => TakenOut) => {
    const next = change(takenRef.current)
    if (JSON.stringify(next) === JSON.stringify(takenRef.current)) return
    takenRef.current = next
    writeTakenOut(client.sample, next)
    setTaken(next)
  }
  const takeOut = (cards: TopicGroup['cards'], topic?: string) =>
    updateTaken(saved => ({ ...saved, ...Object.fromEntries(cards.map(card => [card.id, takenOutRecord(card, topic)])) }))
  const putBack = (id: string) => updateTaken(({ [id]: _gone, ...others }) => others)

  const listIsFresh = useRef(false)
  const waitRefreshPending = useRef(false)
  const endRestoring = (done: string[], cardIds: string[] = []) => {
    for (const id of done) awaitingList.current.delete(id)
    for (const id of cardIds) restoringCardIds.current.delete(id)
    setRestoring(ids => ids.filter(id => !done.includes(id)))
  }
  const applyQueue = (next: QueueAnswer, fresh = false) => {
    listIsFresh.current = fresh && (!next.refreshing || waitRefreshPending.current)
    const complete = completeList(next, fresh)
    const pendingList = reconcileSaved(pendingRef.current, next, fresh)
    if (pendingList !== pendingRef.current && (pendingList.length !== pendingRef.current.length || pendingList.some((item, i) => item !== pendingRef.current[i]))) {
      updatePending(() => pendingList)
    }
    const shown = [...awaitingList.current].filter(id => !next.cards.some(card => card.skipId === id))
    endRestoring(shown)
    const open = reviewRef.current.card
    if (Object.keys(changedRefusedRef.current).length > 0) {
      const completeSnapshot = !next.refreshing && next.complete !== false
        && !next.coverageReason && !next.topicsReading
        && !next.topicUnread?.length && !next.topics.some(g => g.reading)
        && (complete || !next.ageMs)
      const takenMs = next.takenAt ? Date.parse(next.takenAt) : Number.NaN
      if (completeSnapshot && Number.isFinite(takenMs)) {
        let modified = false
        const nextChanged = { ...changedRefusedRef.current }
        for (const [cardId, afterMs] of Object.entries(nextChanged)) {
          if (takenMs > afterMs) {
            delete nextChanged[cardId]
            modified = true
          }
        }
        if (modified) {
          changedRefusedRef.current = nextChanged
          setChangedRefused(nextChanged)
        }
      }
    }
    if (complete) {
      updateTaken(saved => stillTakenOut(saved, next))
      updateSnips(saved => stillSnipRequested(saved, next))
    }
    if (!next.refreshing || next.cards.length > 0) writeCachedQueue(next)
    for (const group of next.topics) {
      if (!topicOrderRef.current.includes(group.name)) topicOrderRef.current.push(group.name)
    }
    queueRef.current = next
    setQueue(next)
    const visibleRaw = withPending(withTakenOut(withSnipRequests(next, snipRef.current), takenRef.current), currentHiddenIds(), pendingRef.current)
    const hiddenChanged = new Set(Object.keys(changedRefusedRef.current))
    const visible = hiddenChanged.size === 0 ? visibleRaw : {
      ...visibleRaw,
      cards: visibleRaw.cards.filter(card => !hiddenChanged.has(card.id)),
      topics: visibleRaw.topics.map(group => ({
        ...group,
        cards: group.cards.filter(card => !hiddenChanged.has(card.id)),
      })).filter(group => group.cards.length > 0 || Boolean(group.reading)),
    }
    if (open) setFlow(items => refreshFlow(items, open, visible, complete))
  }

  const queueRead = useRef(0)
  const queueLoadInFlight = useRef<Promise<QueueAnswer> | null>(null)
  const reloadQueue = async (onCount?: (count: number) => void) => {
    const gen = authGen.current
    const read = ++queueRead.current
    while (queueLoadInFlight.current) {
      await queueLoadInFlight.current.catch(() => null)
      if (gen !== authGen.current) return null as unknown as QueueAnswer
    }
    const active = client.loadQueue(onCount, true)
    queueLoadInFlight.current = active
    let next: QueueAnswer
    try { next = await active } catch (err) {
      if (gen === authGen.current && read === queueRead.current) endRestoring([...awaitingList.current], [...restoringCardIds.current])
      throw err
    } finally {
      if (queueLoadInFlight.current === active) queueLoadInFlight.current = null
    }
    if (gen !== authGen.current || read !== queueRead.current) return next
    setQueueError(null)
    applyQueue(next, true)
    return next
  }

  const isAuthError = (err: unknown) => {
    if (!err || typeof err !== 'object') return false
    const status = 'status' in err ? (err as { status?: number }).status : undefined
    const code = 'code' in err ? (err as { code?: string }).code : undefined
    if (status === 401) return true
    if (status === 403) return code ? code === 'OWNER_AUTH_REQUIRED' : true
    return false
  }
  const clearDeviceReviewState = () => {
    authGen.current += 1
    queueRead.current += 1
    navigation.current += 1
    queueLoadInFlight.current = null
    waitRefreshPending.current = false
    restoringCardIds.current.clear()
    awaitingList.current.clear()
    runsUnderWay.current.clear()
    snipsInFlight.current.clear()
    inFlightApprovals.current.clear()
    topicOrderRef.current = []
    touchedTopicsRef.current.clear()
    if (lockTimerRef.current) {
      clearTimeout(lockTimerRef.current)
      lockTimerRef.current = null
    }
    clearCachedQueue(client.sample)
    clearTakenOut(client.sample)
    clearSnipRequests(client.sample)
    clearPendingAndAccepted(client.sample)
    clearTopicRuns(client.sample)
    clearReturnState()
    writeDrafts(client.sample, {})
    try {
      sessionStorage.removeItem(tabStoreKey(client.sample))
      sessionStorage.removeItem(sentBackShownKey(client.sample))
      sessionStorage.removeItem(bulkVisitKey(client.sample))
      localStorage.removeItem('tinsnips.soundMuted')
    } catch { /* Ignore storage failures on clear. */ }
    setSoundMuted(false)
    takenRef.current = {}
    setTaken({})
    snipRef.current = {}
    setSnipRequests({})
    setFailedSnips({})
    pendingRef.current = []
    setPending([])
    acceptedRef.current = []
    setAcceptedToday([])
    setSessionTotal(0)
    setAcceptedThisVisit(false)
    setDrafts({})
    setTopicRuns([])
    setTopicTicks({})
    setFrozenOpenTopic(null)
    setOpenTopic(undefined)
    changedRefusedRef.current = {}
    setChangedRefused({})
    queueRef.current = null
    setQueue(null)
    setFlow([])
    setPos(0)
    setDetail(null)
    setSkipOpen(false)
    setSkipError(null)
    setCardError(null)
    setFinished(null)
    setSavedReceipts([])
    setMessages([])
    detailCache.current.clear()
    cardLoads.current.clear()
    prefetched.current.clear()
  }
  const applyAuthClearIfNeeded = (err: unknown, fallback: string) => {
    if (isAuthError(err)) {
      clearDeviceReviewState()
    }
    setQueueError(errorMessage(err, fallback))
  }
  const refreshQueue = () => reloadQueue().catch((err: unknown) => {
    if (isAuthError(err)) applyAuthClearIfNeeded(err, LIST_NOT_REFRESHED)
    else setQueueError(LIST_NOT_REFRESHED)
    return null
  })

  const [lookAgain, setLookAgain] = useState(0)
  const hasPreparing = Boolean(liveQueue && preparingCards(liveQueue).length > 0)
  useEffect(() => {
    if (!queue) return
    const reading = Boolean(queue.topicsReading)
    if (!reading && !listIsFresh.current && (queue.refreshing || (queue.ageMs ?? 0) > 0)) {
      waitRefreshPending.current = true
      void refreshQueue().then(next => {
        waitRefreshPending.current = false
        if (next) return
        listIsFresh.current = true
        setLookAgain(count => count + 1)
      })
      return
    }
    const unreadTopics = Boolean(queue.topicUnread?.length)
    const delay = reading ? 400 : queue.refreshing ? REFRESHING_POLL_MS : unreadTopics ? RETRY_MS : hasPreparing ? PREPARING_POLL_MS : IDLE_POLL_MS
    let currentView = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer) clearTimeout(timer)
      if (!currentView || (!reading && document.visibilityState !== 'visible')) return
      timer = setTimeout(look, delay)
    }
    const look = () => {
      if (!currentView) return
      if (!reading && document.visibilityState !== 'visible') return
      if (queueLoadInFlight.current) {
        void queueLoadInFlight.current.finally(() => {
          if (currentView) schedule()
        })
        return
      }
      const gen = authGen.current
      const read = ++queueRead.current
      const active = reading ? client.loadQueue() : client.loadQueue(undefined, true)
      queueLoadInFlight.current = active
      void active.then(next => {
        if (!currentView || gen !== authGen.current || read !== queueRead.current) return
        setQueueError(null)
        applyQueue(next, !reading)
      }).catch((err: unknown) => {
        if (!currentView || gen !== authGen.current) return
        if (isAuthError(err)) {
          applyAuthClearIfNeeded(err, LIST_NOT_REFRESHED)
          return
        }
        if (reading || unreadTopics) setQueueError(LIST_NOT_REFRESHED)
        setLookAgain(count => count + 1)
      }).finally(() => {
        if (queueLoadInFlight.current === active) queueLoadInFlight.current = null
      })
    }
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') {
        if (timer) clearTimeout(timer)
        timer = null
        return
      }
      if (!reading) look()
    }
    schedule()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      currentView = false
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [client, queue, hasPreparing, lookAgain])

  const markHandled = (ids: string[]) => {
    for (const id of ids) forgetCard(id)
    queueRead.current += 1
    setQueue(previous => {
      if (!previous) return null
      const cards = previous.cards.filter(card => !ids.includes(card.id))
      const topics = (previous.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => !ids.includes(card.id)),
      })).filter(group => group.cards.length || group.reading)
      return {
        ...previous,
        cards,
        topics,
        counts: {
          ...previous.counts,
          needs: needsInput(cards).length,
          recommended: recommended(cards).length,
        },
      }
    })
  }

  const rememberCard = (card: CardDetail) => {
    detailCache.current.set(card.id, card)
  }

  const reloadCard = async (cardId: string) => {
    const answer = await fetchCard(cardId, true)
    const card = answer.card
    rememberCard(card)
    const replaced = reviewRef.current.card?.id === cardId && setDetail(card)
    return { card, replaced }
  }

  const reloadBoth = async (cardId: string) => {
    const next = await reloadQueue()
    const { card, replaced } = await reloadCard(cardId)
    const fresh = next.cards.find((item) => item.id === cardId) ?? null
    return { card, differ: replaced || versionsDiffer(fresh, card) }
  }

  useEffect(() => {
    if (initialRead.current === client) return
    initialRead.current = client
    const cached = readCachedQueue(client.sample)
    if (cached && queue?.sample === client.sample) {
      for (const group of cached.topics) {
        if (!topicOrderRef.current.includes(group.name)) topicOrderRef.current.push(group.name)
      }
      return
    }
    if (cached) {
      setQueue(cached)
      return
    }
    const gen = authGen.current
    const read = ++queueRead.current
    const active = client.loadQueue(setReadingCount)
    queueLoadInFlight.current = active
    void active.then(next => {
      if (gen !== authGen.current || read !== queueRead.current) return
      applyQueue(next)
      setQueueError(null)
    }).catch((err: unknown) => {
      if (gen !== authGen.current) return
      applyAuthClearIfNeeded(err, 'The review queue could not be read.')
    }).finally(() => {
      if (queueLoadInFlight.current === active) queueLoadInFlight.current = null
    })
  }, [client])

  const showProgress = (id: string) => (progress: ApproveProgress) => {
    setTopicRuns(runs => runs.map(run => run.id === id && runActive(run)
      ? { ...run, progress: { ...progress, total: progress.total || run.progress.total, done: Math.max(progress.done, run.progress.done) } } : run))
  }

  const toFailedPending = (
    cards: TopicCard[],
    purpose: 'topic' | 'batch',
    snapshotId: string,
    intent: ApproveIntent,
    failureKind: PendingDecision['failureKind'],
    reason?: string,
  ): PendingDecision[] => cards.map(card => ({
    cardId: card.id,
    cardTitle: card.line || card.title,
    destination: card.destination,
    sample: client.sample,
    snapshotId,
    purpose,
    item: { ...approvalItem(card), reviewCycleId: card.reviewCycleId ?? '' },
    intent,
    state: 'failed',
    failureKind,
    error: reason,
  }))

  const settleTopicRun = (
    run: Pick<TopicRun, 'id' | 'topic' | 'cards' | 'left'>,
    purpose: 'topic' | 'batch',
    snapshotId: string,
    intent: ApproveIntent,
    receipts: CardReceipt[],
  ) => {
    forgetRun(client.sample, run.id)
    setTopicRuns(runs => runs.filter(item => item.id !== run.id))
    const accepted = receipts.filter(item => item.result === 'accepted')
    const savedEntries: PendingDecision[] = accepted.flatMap(item => {
      const card = run.cards.find(entry => entry.id === item.id)
      if (!card?.packetVersion) return []
      return [{
        cardId: card.id,
        cardTitle: card.line || card.title,
        destination: card.destination,
        sample: client.sample,
        snapshotId,
        purpose,
        item: { ...approvalItem(card), reviewCycleId: card.reviewCycleId ?? '' },
        intent,
        state: 'saved',
      }]
    })
    if (accepted.length) {
      markAccepted(accepted.map(item => {
        const card = run.cards.find(entry => entry.id === item.id)
        return acceptedKey(item.id, card?.reviewCycleId, card?.packetVersion, run.id)
      }))
      markHandled(accepted.map(item => item.id))
    }
    const unresolved = receipts.flatMap(item => {
      if (item.result === 'accepted') return []
      const card = run.cards.find(entry => entry.id === item.id)
      if (!card) return []
      const kind: PendingDecision['failureKind'] = item.result === 'skipped'
        ? (isUnreadFailureReason(item.reason) ? 'retryable' : 'changed')
        : item.result === 'uncertain' ? 'uncertain' : 'retryable'
      return toFailedPending([card], purpose, snapshotId, intent, kind, item.reason ?? undefined)
    })
    const changedItems = unresolved.filter(entry => entry.failureKind === 'changed')
    if (changedItems.length) {
      const recordedAt = receipts.find(item => item.recordedAt)?.recordedAt
      markChangedRefused(changedItems.map(entry => entry.cardId), recordedAt)
    }
    const settled = [...savedEntries, ...unresolved]
    if (settled.length) {
      const touched = new Set(settled.map(entry => entry.cardId))
      updatePending(list => [...list.filter(entry => !touched.has(entry.cardId)), ...settled])
    }
    void refreshQueue()
  }

  const failTopicRun = (
    run: Pick<TopicRun, 'id' | 'topic' | 'cards'>,
    purpose: 'topic' | 'batch',
    snapshotId: string,
    intent: ApproveIntent,
    err: unknown,
  ) => {
    forgetRun(client.sample, run.id)
    setTopicRuns(runs => runs.filter(item => item.id !== run.id))
    if (isAuthError(err)) {
      applyAuthClearIfNeeded(err, 'Did not save.')
      return
    }
    const kind: PendingDecision['failureKind'] = err instanceof SelectionChanged ? 'changed'
      : err instanceof UnknownOutcome ? 'uncertain' : 'retryable'
    const entries = toFailedPending(run.cards, purpose, snapshotId, intent, kind, errorMessage(err, 'Did not save.'))
    if (kind === 'changed') {
      markChangedRefused(entries.map(entry => entry.cardId), err instanceof SelectionChanged ? err.recordedAt : undefined)
    }
    updatePending(list => [...list.filter(entry => !entries.some(u => u.cardId === entry.cardId)), ...entries])
    if (!(err instanceof UnknownOutcome)) void refreshQueue()
  }

    // Acceptances that were under way when the page was closed.
  useEffect(() => {
    if (!client.followOperation) return
    let mounted = true
    const watchRun = async (stored: ReturnType<typeof storedRuns>[number]) => {
      const { id } = stored
      const runPurpose = stored.purpose ?? 'topic'
      const runSnapshotId = stored.snapshotId ?? ''
      const intent: ApproveIntent = { selectionOperationId: stored.selectionOperationId ?? id, approveOperationId: id }
      const startedAt = stored.createdAt ?? Date.now()
      let remainingCards = [...stored.cards]
      let checkedAfterGrace = false
      const gen = authGen.current
      try {
        while (mounted && gen === authGen.current && remainingCards.length > 0) {
          const receipts = await client.followOperation!(id, showProgress(id))
          if (!mounted || gen !== authGen.current) return
          if (receipts) {
            settleTopicRun({ ...stored, cards: remainingCards }, runPurpose, runSnapshotId, intent, receipts)
            return
          }
          const fresh = await reloadQueue().catch((err: unknown) => {
            if (isAuthError(err)) throw err
            return null
          })
          if (!mounted || gen !== authGen.current) return
          if (fresh && completeList(fresh, true) && Date.now() - startedAt >= MISSING_OPERATION_GRACE_MS) {
            if (!checkedAfterGrace) {
              checkedAfterGrace = true
            } else {
              forgetRun(client.sample, id)
              setTopicRuns(runs => runs.filter(run => run.id !== id))
              const resolvedEntries: PendingDecision[] = remainingCards.map(card => {
                const stillOpen = cardOpenInAnswer(fresh, card.id)
                return toFailedPending(
                  [card],
                  runPurpose,
                  runSnapshotId,
                  intent,
                  stillOpen ? 'missing' : 'gone',
                  stillOpen ? 'Not saved yet.' : `${card.id} is no longer in review`,
                )[0]!
              })
              updatePending(list => [...list.filter(entry => !resolvedEntries.some(m => m.cardId === entry.cardId)), ...resolvedEntries])
              return
            }
          }
          await new Promise(resolve => setTimeout(resolve, RETRY_MISSING_POLL_MS))
        }
      } catch (err: unknown) {
        if (mounted) failTopicRun({ ...stored, cards: remainingCards }, runPurpose, runSnapshotId, intent, err)
      } finally {
        runsUnderWay.current.delete(id)
      }
    }
    for (const stored of storedRuns(client.sample)) {
      const { id, cards } = stored
      if (runsUnderWay.current.has(id)) continue
      runsUnderWay.current.add(id)
      setTopicRuns(runs => [...runs.filter(run => run.id !== id),
        { ...stored, progress: { done: 0, total: cards.length, lost: false }, receipts: null, error: null }])
      void watchRun(stored)
    }
    return () => { mounted = false }
  }, [client])

  const nextTopicName = (currentName: string, groups: TopicGroup[]): string | null => {
    const idx = groups.findIndex(group => group.name === currentName)
    const after = groups.find((group, i) => i > idx && group.cards.length > 0)
    if (after) return after.name
    const before = groups.find((group, i) => i !== idx && group.cards.length > 0)
    return before?.name ?? null
  }

  const acceptTopicGroup = (group: TopicGroup) => {
    if (!liveQueue || acceptLocked || Date.now() < lockedUntilRef.current) return
    const ticks = topicTicks[group.name] ?? {}
    const chosen = group.cards.filter(card => ticks[card.id] !== false)
    const left = group.cards.filter(card => ticks[card.id] === false)
    if (!chosen.length) return
    if (!(liveQueue.sample || (liveQueue.liveActionsEnabled && chosen.every(card => card.liveActionAllowed)))) return

    lockedUntilRef.current = Date.now() + ACCEPT_LOCK_MS
    setAcceptLocked(true)
    updateAcceptedThisVisit(true)
    if (lockTimerRef.current) clearTimeout(lockTimerRef.current)
    lockTimerRef.current = setTimeout(() => setAcceptLocked(false), ACCEPT_LOCK_MS)

    navigation.current++
    if (left.length) takeOut(left, group.name)
    setTopicTicks(({ [group.name]: _done, ...others }) => others)

    const allGroups = bulkGroups(liveQueue)
    touchedTopicsRef.current.delete(group.name)
    setFrozenOpenTopic(null)
    setOpenTopic(nextTopicName(group.name, allGroups))
    try { window.scrollTo(0, 0) } catch { /* jsdom has no scroll */ }

    const items = chosen.map(approvalItem)
    const intent = approvalIds()
    const id = intent.approveOperationId
    const snapshotId = liveQueue.snapshotId
    const purpose = chosen[0]?.purpose ?? 'topic'
    if (startDecision(items.map(item => item.id))) {
      runsUnderWay.current.add(id)
      const run = {
        id,
        topic: group.name,
        snapshotId,
        purpose,
        selectionOperationId: intent.selectionOperationId,
        createdAt: Date.now(),
        cards: chosen,
        left,
      }
      storeRun(client.sample, run)
      setTopicRuns(runs => [...runs.filter(item => item.id !== id),
        { ...run, progress: { done: 0, total: items.length, lost: false }, receipts: null, error: null }])
      const gen = authGen.current
      void client.approve(items, snapshotId, intent, purpose, showProgress(id))
        .then(receipts => { if (gen === authGen.current) settleTopicRun(run, purpose, snapshotId, intent, receipts) })
        .catch((err: unknown) => {
          if (gen === authGen.current) failTopicRun(run, purpose, snapshotId, intent, err)
        })
        .finally(() => runsUnderWay.current.delete(id))
    }
  }

  const sendMakeSnip = (entry: SnipRequestEntry) => {
    if (!client.makeSnip || snipsInFlight.current.has(entry.operationId)) return
    const gen = authGen.current
    snipsInFlight.current.add(entry.operationId)
    void client.makeSnip({
      cardId: entry.cardId,
      reviewCycleId: entry.reviewCycleId,
      resultVersion: entry.resultVersion || undefined,
      packetVersion: entry.packetVersion || undefined,
      operationId: entry.operationId,
    }).then(result => {
      if (gen !== authGen.current) return
      updateSnips(saved => saved[entry.cardId]
        ? { ...saved, [entry.cardId]: { ...saved[entry.cardId]!, state: result.state, confirmed: true } }
        : saved)
      void refreshQueue()
    }).catch((err: unknown) => {
      if (gen !== authGen.current) return
      if (isAuthError(err)) {
        applyAuthClearIfNeeded(err, 'Could not request Snip.')
        return
      }
      updateSnips(({ [entry.cardId]: _reverted, ...rest }) => rest)
      setFailedSnips(prev => ({ ...prev, [entry.cardId]: entry }))
      void refreshQueue()
    }).finally(() => {
      snipsInFlight.current.delete(entry.operationId)
    })
  }

  const requestMakeSnip = (entry: SnipRequestEntry, fromDetail = false) => {
    if (!liveQueue) return
    setFailedSnips(({ [entry.cardId]: _gone, ...rest }) => rest)
    const persistedEntry: SnipRequestEntry = { ...entry, confirmed: !client.makeSnip }
    updateSnips(saved => ({ ...saved, [entry.cardId]: persistedEntry }))
    if (fromDetail) {
      closeDetail()
      dropCardHistory()
    } else if (openTopic) {
      const allGroups = bulkGroups(liveQueue)
      const currentGroup = allGroups.find(group => group.name === openTopic)
      if (currentGroup && currentGroup.cards.every(card => card.id === entry.cardId)) {
        touchedTopicsRef.current.delete(openTopic)
        setFrozenOpenTopic(null)
        setOpenTopic(nextTopicName(openTopic, allGroups))
      } else if (currentGroup) {
        touchedTopicsRef.current.add(openTopic)
        setFrozenOpenTopic(prev => prev?.topic === openTopic
          ? { topic: openTopic, ids: new Set([...prev.ids].filter(id => id !== entry.cardId)) }
          : { topic: openTopic, ids: new Set(currentGroup.cards.filter(card => card.id !== entry.cardId).map(card => card.id)) })
      }
    }
    sendMakeSnip(persistedEntry)
  }

  useEffect(() => {
    detailCache.current = new Map()
    cardLoads.current = new Map()
    prefetched.current = new Set()
    setTab(readSavedTab(client.sample))
    const stored = readPendingDecisions(client.sample)
    pendingRef.current = stored
    setPending(stored)
    const snips = readSnipRequests(client.sample)
    snipRef.current = snips
    setSnipRequests(snips)
    const acc = readAcceptedToday(client.sample)
    acceptedRef.current = acc
    setAcceptedToday(acc)
    setAcceptedThisVisit(readAcceptedThisVisit(client.sample))
    const restoredOps = new Set<string>()
    for (const entry of stored) {
      if ((entry.state === 'saving' || entry.failureKind === 'uncertain') && !restoredOps.has(entry.intent.approveOperationId)) {
        restoredOps.add(entry.intent.approveOperationId)
        void sendApproval(entry, 'restore')
      }
    }
    for (const entry of Object.values(snips)) {
      if (entry.state === 'preparing' && entry.confirmed !== true && client.makeSnip) {
        sendMakeSnip(entry)
      }
    }
  }, [client])

  const prefetchCards = useCallback(async (cards: QueueCard[], serial = true) => {
    const gen = authGen.current
    const loadOne = async (card: QueueCard) => {
      if (gen !== authGen.current) return
      const version = card.id + selectionVersion(card)
      const cached = detailCache.current.get(card.id)
      if (prefetched.current.has(version) && cached) return
      prefetched.current.add(version)
      if (card.poster) new Image().src = card.poster
      try {
        const answer = await fetchCard(card.id)
        if (gen !== authGen.current) return
        rememberCard(answer.card)
      } catch (err: unknown) {
        if (gen !== authGen.current) return
        if (isAuthError(err)) {
          applyAuthClearIfNeeded(err, 'The review queue could not be read.')
        }
      }
    }
    if (serial) {
      for (const card of cards) {
        if (gen !== authGen.current) break
        await loadOne(card)
      }
      return
    }
    await Promise.all(cards.map(loadOne))
  }, [client])

  useEffect(() => {
    if (!liveQueue) return
    if (!current) {
      const ahead = individualCards(liveQueue)
        .filter(card => card.group !== 'skipped' && !hiddenIds.has(card.id))
        .slice(0, 2)
      void prefetchCards(ahead, false)
      return
    }
    const ahead = flow.slice(pos + 1).filter(card => !hiddenIds.has(card.id)).slice(0, 3)
    void prefetchCards(ahead, true)
  }, [client, liveQueue, current?.id, pos, flow, hiddenIds, prefetchCards])

  useEffect(() => {
    if (!queue || !liveQueue || restored.current) return
    const saved = loadReturnState()
    if (!saved || (saved.sample !== undefined && saved.sample !== liveQueue.sample)) {
      restored.current = true
      return
    }
    const rows = [...(liveQueue.takenOut ?? []), ...liveQueue.cards]
    const complete = completeList(queue, listIsFresh.current)
    const card = rows.find(item => item.id === saved.cardId && item.group !== 'skipped')
    if (!complete && ((!card && !hiddenIds.has(saved.cardId)) ||
      saved.flowIds?.some(id => !hiddenIds.has(id) && !rows.some(row => row.id === id)))) return
    restored.current = true
    clearReturnState()
    if (hiddenIds.has(saved.cardId)) return
    if (!card) {
      setQueueError('The card you were reviewing is no longer in the queue.')
      return
    }
    const savedRows = saved.flowIds
      ? saved.flowIds.flatMap(id => rows.find(item => item.id === id) ?? [])
      : [card]
    const items = refreshFlow(savedRows, card, liveQueue, complete)
    setFlow(items)
    setPos(Math.max(0, items.findIndex(item => item.id === card.id)))
    returning.current = saved
  }, [client, queue, liveQueue, hiddenIds])

  useEffect(() => {
    const save = () => {
      if (modalBusy) return clearReturnState()
      if (!queue || !current || !detail) return
      const left = loadReturnState()
      if (left?.cardId === current.id) return saveReturnState({ ...left, ...readingPlace() })
      saveReturnState({
        ...readingPlace(),
        cardId: current.id,
        chapterId: restore?.chapterId ?? null,
        recording: restore?.recording ?? null,
        playback: restore?.playback,
        timeS: restore?.timeS ?? 0,
        playing: false,
        sample: queue.sample,
        selectedIds: [],
        flowIds: flow.map(card => card.id),
        revision: revision(detail),
      })
    }
    window.addEventListener('pagehide', save)
    return () => window.removeEventListener('pagehide', save)
  }, [queue, current, detail, flow, restore, modalBusy])

  useEffect(() => {
    if (!current) return
    if ((history.state as { tinsnips?: string } | null)?.tinsnips !== current.id) {
      history.pushState({ tinsnips: current.id }, '')
    }
  }, [current?.id])

  useEffect(() => {
    const mark = (history.state as { tinsnips?: string } | null)?.tinsnips
    if (skipOpen) {
      if (mark !== 'sheet') history.pushState({ tinsnips: 'sheet' }, '')
      return
    }
    if (leavingHistory.current) {
      leavingHistory.current = false
      if (mark === 'sheet') return
    }
    if (mark === 'sheet') {
      history.replaceState(current ? { tinsnips: current.id } : {}, '')
    }
  }, [skipOpen, current?.id])

  useEffect(() => {
    const onBack = () => {
      const mark = (history.state as { tinsnips?: string } | null)?.tinsnips
      if (skipOpen && mark !== 'sheet') {
        setSkipOpen(false)
        return
      }
      if (current && mark !== current.id) {
        closeDetail()
      }
    }
    window.addEventListener('popstate', onBack)
    return () => window.removeEventListener('popstate', onBack)
  }, [skipOpen, current])

  const leaveOverlay = () => {
    if ((history.state as { tinsnips?: string } | null)?.tinsnips) {
      leavingHistory.current = true
      history.back()
    }
  }

  const dropCardHistory = () => {
    if ((history.state as { tinsnips?: string } | null)?.tinsnips) history.replaceState({}, '')
  }

  useEffect(() => {
    if (finished?.navigation === undefined) return
    const stay = () => { navigation.current++ }
    document.addEventListener('pointerdown', stay, true)
    document.addEventListener('click', stay, true)
    return () => {
      document.removeEventListener('pointerdown', stay, true)
      document.removeEventListener('click', stay, true)
    }
  }, [finished])

  useEffect(() => {
    const receipt = savedReceipts.at(-1)
    if (!finished || finished.navigation !== navigation.current || !receipt || skipping.length || pending.some(entry => entry.state !== 'saved')) return
    const timer = setTimeout(() => {
      if (finished.navigation !== navigation.current) return
      setFinished(null)
      addMessage(receipt.text)
      setSavedReceipts([])
    }, 1500)
    return () => clearTimeout(timer)
  }, [finished, pending, savedReceipts, skipping, addMessage])

  useEffect(() => {
    if (!detail || detail.id !== current?.id || detail.reviewRun.state !== 'running') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      try {
        const answer = await fetchCard(detail.id)
        if (cancelled) return
        const card = answer.card
        rememberCard(card)
        if (setDetail(card)) setChangedMeanwhile(true)
        if (card.reviewRun.state !== 'running') {
          await refreshQueue()
          return
        }
      } catch (err) {
        if (cancelled) return
        if (isAuthError(err)) {
          applyAuthClearIfNeeded(err, 'Could not read the evidence run.')
          return
        }
        if (cardMissing(err)) {
          forgetCard(detail.id)
          setDetail(null)
        }
        setCardError(errorMessage(err, 'Could not read the evidence run.'))
      }
      if (!cancelled) timer = setTimeout(check, 3000)
    }
    timer = setTimeout(check, 3000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [client, current?.id, detail?.id, detail?.reviewRun.state, detail?.packetVersion])

  useEffect(() => {
    if (!current || modalBusy) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      void fetchCard(current.id).then((answer) => {
        if (reviewRef.current.card?.id !== current.id) return
        const card = answer.card
        const saved = loadReturnState()
        if (saved?.cardId === current.id) {
          clearReturnState()
          if (saved.revision === revision(card)) setRestore(saved)
        }
        rememberCard(card)
        const replaced = setDetail(card)
        const queued = queue?.cards.find((item) => item.id === current.id) ?? current
        const savedDiffers = saved?.cardId === current.id && saved.revision !== revision(card)
        if (replaced || savedDiffers || versionsDiffer(queued, card)) setChangedMeanwhile(true)
      }).catch((err: unknown) => {
        if (reviewRef.current.card?.id !== current.id) return
        if (isAuthError(err)) {
          applyAuthClearIfNeeded(err, 'Could not load this card.')
          return
        }
        if (cardMissing(err)) {
          forgetCard(current.id)
          setDetail(null)
        }
        setCardError(errorMessage(err, 'Could not load this card.'))
      })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [client, current?.id, queue, modalBusy])

  useEffect(() => {
    setCardError(null)
    setSkipError(null)
    setStagedApproval(false)
  }, [current?.id])

  useEffect(() => {
    reopenAt.current = returning.current
    if (!current?.id) {
      setDetail(null)
      return
    }
    const cardId = current.id
    const gen = authGen.current
    let cancelled = false
    const cached = detailCache.current.get(cardId)
    if (cached) {
      const saved = returning.current
      if (saved?.cardId === cardId && saved.revision === revision(cached)) {
        setRestore(saved)
        returning.current = null
      }
      setDetail(cached)
    }
    void fetchCard(cardId).then(async (answer) => {
      if (cancelled || gen !== authGen.current) return
      const card = answer.card
      rememberCard(card)
      const saved = returning.current
      returning.current = null
      let changed = Boolean(cached && revision(cached) !== revision(card))
      if (saved?.cardId === cardId) {
        if (saved.revision === revision(card)) setRestore(saved)
        else changed = true
      }
      const queued = reviewRef.current.card
      if (queued && versionsDiffer(queued, card)) {
        setChangedMeanwhile(true)
        if (versionReloadFor.current !== cardId) {
          versionReloadFor.current = cardId
          const again = await reloadBoth(cardId)
          if (cancelled || gen !== authGen.current) return
          const restoreChanged = Boolean(saved?.cardId === cardId && saved.revision !== revision(again.card))
          const cachedChanged = Boolean(cached && revision(cached) !== revision(again.card))
          setChangedMeanwhile(restoreChanged || cachedChanged || again.differ)
          return
        }
      }
      const replaced = setDetail(card)
      setChangedMeanwhile(changed || replaced || versionsDiffer(queued, card))
    }).catch((err: unknown) => {
      if (cancelled || gen !== authGen.current) return
      if (isAuthError(err)) {
        applyAuthClearIfNeeded(err, 'Could not load this card.')
        return
      }
      if (cardMissing(err)) {
        forgetCard(cardId)
        setDetail(null)
        setCardError(errorMessage(err, 'Could not load this card.'))
        return
      }
      const kept = detailCache.current.get(cardId)
      if (kept && setDetail(kept)) setChangedMeanwhile(true)
      if (!kept) setCardError(errorMessage(err, 'Could not load this card.'))
    })
    return () => {
      cancelled = true
    }
  }, [client, current?.id])

  const listScroll = useRef(0)

  const openFlow = (cards: QueueCard[], index = 0) => {
    const target = cards[index]
    if (!target) return
    if (!restored.current) {
      restored.current = true
      clearReturnState()
    }
    navigation.current++
    listScroll.current = window.scrollY
    try { window.scrollTo(0, 0) } catch { /* jsdom has no scroll */ }
    setFlow(cards)
    setPos(index)
    setDetail(detailCache.current.get(target.id) ?? null)
    setFinished(null)
    setSavedReceipts([])
    setStagedApproval(false)
    setChangedMeanwhile(false)
    setCardError(null)
  }

  const closeDetail = () => {
    navigation.current++
    setSkipOpen(false)
    setStagedApproval(false)
    setClipSessionStarted(false)
    setFlow([])
    setPos(0)
    setDetail(null)
    setCardError(null)
    setSkipError(null)
    setRestore(null)
    setFinished(null)
    clearReturnState()
    try { window.scrollTo(0, listScroll.current) } catch { /* jsdom has no scroll */ }
  }

  const openTakenOut = useRef<string | null>(null)
  useEffect(() => {
    const id = current?.id ?? null
    const busyOnCurrent = modalBusy || (id ? hiddenIds.has(id) : false) || (id ? restoringCardIds.current.has(id) : false)
    if (current?.group === 'skipped' && !busyOnCurrent) {
      openTakenOut.current = null
      closeDetail()
      dropCardHistory()
      return
    }
    if (!id) {
      openTakenOut.current = null
      return
    }
    if (taken[id]) {
      openTakenOut.current = id
      return
    }
    if (openTakenOut.current !== id || busyOnCurrent) {
      openTakenOut.current = null
      return
    }
    openTakenOut.current = null
    closeDetail()
    dropCardHistory()
    addMessage('This card changed.')
  }, [taken, current?.id, current?.group, modalBusy, pending, addMessage])

  const advance = (fromApprove = false) => {
    const { flow } = reviewRef.current
    navigation.current++
    setChangedMeanwhile(false)
    setSkipOpen(false)
    setStagedApproval(false)
    setSkipError(null)
    setCardError(null)
    setRestore(null)
    clearReturnState()
    const hidden = currentHiddenIds()
    const pendingSkipped = new Set(
      pendingRef.current.filter(entry => entry.action === 'skip' && entry.state !== 'failed').map(entry => entry.cardId),
    )
    let nextPos = pos + 1
    while (nextPos < flow.length && (hidden.has(flow[nextPos]!.id) || pendingSkipped.has(flow[nextPos]!.id))) {
      nextPos++
    }
    if (nextPos >= flow.length) {
      if (fromApprove) behindListTap.changed()
      setSkipOpen(false)
      setClipSessionStarted(false)
      setFlow([])
      setPos(0)
      setDetail(null)
      clearReturnState()
      dropCardHistory()
      if (fromApprove) setFinished({ navigation: navigation.current })
      else if (savedReceipts.length) {
        for (const item of savedReceipts) addMessage(item.text)
        setSavedReceipts([])
      }
      return false
    }
    const nextCard = flow[nextPos]!
    setPos(nextPos)
    setDetail(detailCache.current.get(nextCard.id) ?? null)
    movedOn.current = !fromApprove
    return true
  }

  const guardSend = (): boolean => {
    if (!detailReady || !detail || !current || detail.id !== current.id) return false
    if (versionsDiffer(current, detail)) {
      setChangedMeanwhile(true)
      void reloadBoth(current.id).catch((err: unknown) => setCardError(errorMessage(err, 'Could not refresh this card.')))
      return false
    }
    return true
  }

  const sendApproval = async (decision: PendingDecision, mode: 'send' | 'restore' | 'check', retryKind?: PendingDecision['failureKind']) => {
    const opId = decision.intent.approveOperationId
    const flightKey = `${opId}:${decision.cardId}`
    if (inFlightApprovals.current.has(flightKey)) return
    inFlightApprovals.current.add(flightKey)
    const action = decision.action ?? 'approve'
    const isSkip = action === 'skip' || action === 'send_back'
    const onProgress = (progress: ApproveProgress) => {
      updatePending(list => list.map(entry =>
        entry.intent.approveOperationId === opId && entry.cardId === decision.cardId && entry.state === 'saving'
          ? { ...entry, lost: progress.lost }
          : entry,
      ))
    }
    const callSkip = (intent: ApproveIntent) => client.skip({
      cardId: decision.item.id,
      reviewCycleId: decision.item.reviewCycleId,
      textVersion: decision.item.textVersion,
      resultVersion: decision.item.resultVersion,
      verdictAt: decision.item.verdictAt,
      commentMarks: decision.item.commentMarks,
      packetVersion: decision.item.packetVersion,
      path: action === 'send_back' ? 'request_changes' : 'later',
      note: decision.skipNote ?? null,
      operationId: intent.approveOperationId,
    }, onProgress).then(receipt => [receipt])

    const gen = authGen.current
    let nextOpId = opId
    const startedAt = decision.createdAt ?? Date.now()
    try {
      let nextReceipts: CardReceipt[] | null = null
      if (mode !== 'send') {
        if (!client.followOperation) {
          if (isSkip && mode === 'restore') return
          throw new UnknownOutcome('The result is not known yet.')
        }
        nextReceipts = await client.followOperation(opId, onProgress)
        if (gen !== authGen.current) return
        if (!nextReceipts && mode === 'restore') {
          if (isSkip || decision.purpose === 'single') {
            replacePendingEntry(decision, { ...decision, state: 'failed', failureKind: 'missing', error: 'Not saved yet.' })
            return
          }
          let checkedAfterGrace = false
          while (true) {
            const fresh = await reloadQueue().catch((err: unknown) => {
              if (isAuthError(err)) throw err
              return null
            })
            if (gen !== authGen.current) return
            if (fresh && completeList(fresh, true) && Date.now() - startedAt >= MISSING_OPERATION_GRACE_MS) {
              if (!checkedAfterGrace) checkedAfterGrace = true
              else {
                const stillOpen = cardOpenInAnswer(fresh, decision.cardId)
                replacePendingEntry(decision, {
                  ...decision,
                  state: 'failed',
                  failureKind: stillOpen ? 'missing' : 'gone',
                  error: stillOpen ? 'Not saved yet.' : `${decision.cardId} is no longer in review`,
                })
                return
              }
            }
            await new Promise(resolve => setTimeout(resolve, RETRY_MISSING_POLL_MS))
            if (gen !== authGen.current) return
            const polled = await client.followOperation(opId, onProgress)
            if (gen !== authGen.current) return
            if (polled) {
              nextReceipts = polled
              break
            }
          }
        }
        if (nextReceipts) {
          const siblingDecisions = mode === 'restore'
            ? pendingRef.current.filter(entry => entry.intent.approveOperationId === opId && entry !== decision)
            : []
          if (!isSkip) {
            for (const settled of nextReceipts) {
              if (settled.result === 'accepted') {
                const targetEntry = settled.id === decision.cardId ? decision : siblingDecisions.find(entry => entry.cardId === settled.id) ?? decision
                markAccepted([acceptedKey(settled.id, targetEntry.item.reviewCycleId, targetEntry.item.packetVersion, nextOpId)])
                markHandled([settled.id])
              }
            }
          }
          for (const sib of siblingDecisions) {
            const sibReceipt = nextReceipts.find(r => r.id === sib.cardId)
            if (!sibReceipt || (isSkip ? sibReceipt.result === 'skipped' : sibReceipt.result === 'accepted')) {
              if (sibReceipt) replacePendingEntry(sib, { ...sib, state: 'saved' })
              continue
            }
            const sibChanged = !isSkip && sibReceipt.result === 'skipped' && !isUnreadFailureReason(sibReceipt.reason)
            const sibUncertain = sibReceipt.result === 'uncertain'
            if (sibChanged) markChangedRefused([sib.cardId], sibReceipt.recordedAt)
            replacePendingEntry(sib, {
              ...sib,
              state: 'failed',
              lost: false,
              error: sibReceipt.reason ?? 'Approval was refused.',
              failureKind: sibChanged ? 'changed' : sibUncertain ? 'uncertain' : 'retryable',
            })
          }
          const matched = nextReceipts.find(receipt => receipt.id === decision.cardId)
          const doneResult = isSkip ? 'skipped' : 'accepted'
          if (matched && matched.result !== doneResult && mode === 'check') {
            if (!isSkip && matched.result === 'skipped' && !isUnreadFailureReason(matched.reason)) {
              forgetCard(decision.cardId)
              markChangedRefused([decision.cardId], matched.recordedAt)
              replacePendingEntry(decision, {
                ...decision,
                state: 'failed',
                lost: false,
                error: matched.reason ?? 'This card changed.',
                failureKind: 'changed',
              })
              void refreshQueue()
              return
            }
            const confirmedNotSaved = matched.result === 'failed'
              || (!isSkip && matched.result === 'skipped' && isUnreadFailureReason(matched.reason))
            if (retryKind === 'uncertain') {
              if (!confirmedNotSaved) {
                replacePendingEntry(decision, {
                  ...decision,
                  state: 'failed',
                  lost: false,
                  error: matched.reason ?? 'The outcome is not confirmed yet.',
                  failureKind: 'uncertain',
                })
                return
              }
              const freshIntent = approvalIds()
              nextOpId = freshIntent.approveOperationId
              const updated: PendingDecision = { ...decision, intent: freshIntent, state: 'saving', lost: false }
              replacePendingEntry(decision, updated)
              decision = updated
              nextReceipts = isSkip
                ? await callSkip(freshIntent)
                : await client.approve([decision.item], decision.snapshotId, freshIntent, decision.purpose, onProgress)
              if (gen !== authGen.current) return
            } else {
              nextReceipts = null
            }
          } else if (matched && matched.result === doneResult) {
            // Settled cleanly below
          } else if (mode === 'check') {
            if (retryKind === 'uncertain') {
              replacePendingEntry(decision, {
                ...decision,
                state: 'failed',
                lost: false,
                error: 'The outcome is not confirmed yet.',
                failureKind: 'uncertain',
              })
              return
            }
            nextReceipts = null
          }
        }
      }
      if (!nextReceipts) {
        const hadSiblings = pendingRef.current.some(item => item !== decision && item.intent.approveOperationId === opId)
        if (mode === 'check' && retryKind !== 'uncertain' && (hadSiblings || retryKind === 'missing' || retryKind === 'retryable')) {
          const freshQ = await reloadQueue().catch((err: unknown) => {
            if (isAuthError(err)) throw err
            return null
          })
          if (gen !== authGen.current) return
          if (!isSkip && freshQ && completeList(freshQ, true) && !cardOpenInAnswer(freshQ, decision.cardId)) {
            replacePendingEntry(decision, {
              ...decision,
              state: 'failed',
              failureKind: 'gone',
              error: `${decision.cardId} is no longer in review`,
              lost: false,
            })
            return
          }
          const freshTopicCard = freshQ ? topicCard(freshQ, decision.cardId) : undefined
          const freshQueueCard = freshQ?.cards.find(card => card.id === decision.cardId)
          if ((decision.purpose === 'topic' || decision.purpose === 'batch') && freshQ && (!freshTopicCard || freshQueueCard?.snipState)) {
            forgetCard(decision.cardId)
            replacePendingEntry(decision, {
              ...decision,
              state: 'failed',
              lost: false,
              error: `${decision.cardId} changed`,
              failureKind: 'changed',
            })
            void refreshQueue()
            return
          }
          const freshPurpose = decision.purpose
          // Keep decision.item (exact tapped packetVersion & reviewCycleId); never adopt a newer queue version without review.
          const freshSnapshotId = freshQ?.snapshotId ?? decision.snapshotId
          const freshIntent = approvalIds()
          nextOpId = freshIntent.approveOperationId
          const updated: PendingDecision = {
            ...decision,
            purpose: freshPurpose,
            snapshotId: freshSnapshotId,
            intent: freshIntent,
            state: 'saving',
            createdAt: Date.now(),
            lost: false,
            error: undefined,
            failureKind: undefined,
          }
          replacePendingEntry(decision, updated)
          decision = updated
          nextReceipts = isSkip
            ? await callSkip(freshIntent)
            : await client.approve([decision.item], freshSnapshotId, freshIntent, freshPurpose, onProgress)
          if (gen !== authGen.current) return
        } else {
          const useIntent = decision.intent
          nextReceipts = isSkip
            ? await callSkip(useIntent)
            : await client.approve(
              [decision.item],
              decision.snapshotId,
              useIntent,
              decision.purpose,
              onProgress,
            )
          if (gen !== authGen.current) return
        }
      }
      if (gen !== authGen.current) return
      const item = nextReceipts.find(receipt => receipt.id === decision.cardId)
      if (!isSkip && item?.result === 'accepted') {
        if (takenRef.current[item.id]) putBack(item.id)
        if (snipRef.current[item.id]) updateSnips(({ [item.id]: _gone, ...rest }) => rest)
        markAccepted([acceptedKey(item.id, decision.item.reviewCycleId, decision.item.packetVersion, nextOpId)])
        markHandled([item.id])
        updatePending(list => [...list.filter(entry => entry.cardId !== decision.cardId), { ...decision, state: 'saved' }])
        setSavedReceipts(prev => [...prev, { id: item.id, text: `${item.id} accepted.` }])
        void refreshQueue()
        return
      }
      if (isSkip && item?.result === 'skipped') {
        if (action === 'send_back') {
          clearDraft(decision.cardId)
          if (snipRef.current[item.id]) updateSnips(({ [item.id]: _gone, ...rest }) => rest)
          markHandled([item.id])
          if (claimSentBackNotice(client.sample, `${opId}:${decision.cardId}`)) {
            const text = `${item.id} sent back.`
            if (reviewRef.current.finished) setFinished({ text })
            else addMessage(text)
          }
        } else {
          putBack(decision.cardId)
        }
        replacePendingEntry(decision, { ...decision, state: 'saved' })
        void refreshQueue()
        return
      }
      const changed = !isSkip && item?.result === 'skipped' && !isUnreadFailureReason(item?.reason)
      const uncertain = !item || item.result === 'uncertain'
      const reason = item?.reason ?? (isSkip ? 'Skip was refused.' : `Approval result: ${item?.result ?? 'uncertain'}.`)
      if (!uncertain && !isSkip) forgetCard(decision.cardId)
      if (changed) markChangedRefused([decision.cardId], item?.recordedAt)
      replacePendingEntry(decision, {
        ...decision,
        state: 'failed',
        lost: false,
        error: reason,
        failureKind: changed ? 'changed' : uncertain ? 'uncertain' : 'retryable',
      })
      void refreshQueue()
    } catch (err: unknown) {
      if (gen !== authGen.current) return
      if (isAuthError(err)) {
        applyAuthClearIfNeeded(err, isSkip ? 'Skip was refused.' : 'Approval was refused.')
        return
      }
      if (err instanceof SelectionChanged) {
        forgetCard(decision.cardId)
        markChangedRefused([decision.cardId], err.recordedAt)
        replacePendingEntry(decision, {
          ...decision,
          state: 'failed',
          lost: false,
          error: err.detail ?? 'This card changed. Take a fresh look before you decide.',
          failureKind: 'changed',
        })
        void refreshQueue()
        return
      }
      const msg = errorMessage(err, isSkip ? 'Skip was refused.' : 'Approval was refused.')
      const unknown = err instanceof UnknownOutcome
      replacePendingEntry(decision, {
        ...decision,
        state: 'failed',
        lost: false,
        error: msg,
        failureKind: unknown ? 'uncertain' : 'retryable',
      })
      if (!unknown) void refreshQueue()
    } finally {
      inFlightApprovals.current.delete(flightKey)
    }
  }

  const runApprove = () => {
    if (!liveQueue || !detail || !current || !detailReady || detail.id !== current.id) return
    if (!actionsEnabled || detail.gathering || detail.stale || detail.hold) return
    if (!detail.destination) {
      setCardError(detail.finding.questionIncomplete ? QUESTION_INCOMPLETE : (detail.approvalBlocker ?? 'Accept card is off because the next Jira step is missing.'))
      return
    }
    if (!guardSend()) return
    updateAcceptedThisVisit(true)
    const frozen: PendingDecision = {
      cardId: detail.id,
      cardTitle: cardDisplayTitle({ line: savedLine ?? detail.line, preparedTitle: detail.preparedTitle, title: detail.title }),
      destination: detail.destination,
      sample: liveQueue.sample,
      snapshotId: liveQueue.snapshotId,
      purpose: fromTopic ? 'topic' : 'single',
      item: { ...approvalItem(detail), reviewCycleId: detail.reviewCycleId },
      intent: approvalIds(),
      createdAt: Date.now(),
      state: 'saving',
    }
    approveTap.changed()
    if (!startDecision([detail.id], frozen)) return
    void sendApproval(frozen, 'send')
    advance(true)
  }

  const retryPending = (entry: PendingDecision, fromStartPage = false) => {
    const flightKey = `${entry.intent.approveOperationId}:${entry.cardId}`
    if (!pendingRef.current.includes(entry) || inFlightApprovals.current.has(flightKey)) return
    if (fromStartPage && entry.failureKind === 'changed') {
      lookAgainPending(entry)
      return
    }
    navigation.current++
    const retryKind = entry.failureKind
    const checkFirst = Boolean(client.followOperation)
      && (retryKind !== 'missing'
        ? (fromStartPage || retryKind === 'uncertain')
        : (entry.purpose !== 'single' || entry.action === 'skip' || entry.action === 'send_back'))
    const next: PendingDecision = {
      ...entry,
      intent: !checkFirst && retryKind === 'retryable' ? approvalIds() : entry.intent,
      state: 'saving',
      createdAt: Date.now(),
      error: undefined,
      failureKind: undefined,
      lost: false,
    }
    replacePendingEntry(entry, next)
    void sendApproval(next, checkFirst ? 'check' : 'send', retryKind)
    if (current?.id === entry.cardId) {
      approveTap.changed()
      advance(true)
    }
  }

  const lookAgainPending = (entry: PendingDecision) => {
    const opened = ++navigation.current
    const report = (message: string) => {
      if (reviewRef.current.card) setCardError(message)
      else setQueueError(message)
    }
    const gen = authGen.current
    const request = reloadQueue()
    const read = queueRead.current
    void request.then(next => {
      if (gen !== authGen.current || navigation.current !== opened || queueRead.current !== read || !pendingRef.current.includes(entry)) return
      const { cardId, cardTitle } = entry
      const topic = topicCard(next, cardId)
      if (topic && !next.refreshing) takeOut([topic])
      const hydrated = withPending(withTakenOut(withSnipRequests(next, snipRef.current), takenRef.current), currentHiddenIds())
      const flowItems = reviewFlow(hydrated, cardId)
      const items = flowItems.length ? flowItems : hydrated.cards.filter(card => card.id === cardId)
      const index = items.findIndex(card => card.id === cardId)
      if (next.refreshing || index < 0) {
        const gone = completeList(next, true) && !topic && !next.cards.some(card => card.id === cardId)
        if (gone) replacePendingEntry(entry, null)
        const message = gone ? `${cardTitle} is no longer in the review queue.` : `Could not open ${cardTitle}. Please look again.`
        report(message)
        return
      }
      forgetCard(cardId)
      replacePendingEntry(entry, null)
      openFlow(items, index)
      if (reviewRef.current.card?.id === cardId) {
        void reloadCard(cardId).catch((err: unknown) => {
          if (gen !== authGen.current) return
          if (isAuthError(err)) applyAuthClearIfNeeded(err, 'Could not load this card.')
          else if (reviewRef.current.card?.id === cardId) setCardError(errorMessage(err, 'Could not load this card.'))
        })
      }
    }).catch((err: unknown) => {
      if (gen !== authGen.current) return
      if (navigation.current === opened) {
        if (isAuthError(err)) applyAuthClearIfNeeded(err, 'Could not refresh the list.')
        else report(`Could not open ${entry.cardTitle}. ${errorMessage(err, 'Could not refresh the list.')}`)
      }
    })
  }

  const runSkip = (path: 'later' | 'request_changes', note: string | null) => {
    if (!liveQueue || !actionsEnabled || modalBusy || !detail || !current) return
    if (!guardSend()) return
    navigation.current++
    const action: PendingAction = path === 'request_changes' ? 'send_back' : 'skip'
    const operationId = newOperationId()
    const intent: ApproveIntent = { selectionOperationId: operationId, approveOperationId: operationId }
    const frozen: PendingDecision = {
      cardId: detail.id,
      cardTitle: savedLine ?? detail.preparedTitle ?? detail.title,
      destination: action === 'send_back' ? 'Queued' : 'Skipped',
      action,
      skipNote: note,
      sample: liveQueue.sample,
      snapshotId: liveQueue.snapshotId,
      purpose: 'single',
      item: { ...approvalItem(detail), reviewCycleId: detail.reviewCycleId },
      intent,
      createdAt: Date.now(),
      state: 'saving',
    }
    approveTap.changed()
    if (!startDecision([detail.id], frozen)) return
    setSkipError(null)
    if (action === 'send_back') setSkipOpen(false)
    prefetchCards(flow.slice(pos + 1).filter(card => !hiddenIds.has(card.id)).slice(0, 2))
    advance(false)
    void sendApproval(frozen, 'send')
  }

  const runSkipLoading = () => {
    if (!liveQueue || !actionsEnabled || modalBusy || !current || !current.packetVersion) return
    navigation.current++
    const operationId = newOperationId()
    const intent: ApproveIntent = { selectionOperationId: operationId, approveOperationId: operationId }
    const frozen: PendingDecision = {
      cardId: current.id,
      cardTitle: cardDisplayTitle({ line: savedLine ?? current.line, preparedTitle: current.preparedTitle, title: current.title }),
      destination: 'Skipped',
      action: 'skip',
      skipNote: null,
      sample: liveQueue.sample,
      snapshotId: liveQueue.snapshotId,
      purpose: 'single',
      item: { ...approvalItem(current), reviewCycleId: current.reviewCycleId ?? '' },
      intent,
      createdAt: Date.now(),
      state: 'saving',
    }
    approveTap.changed()
    if (!startDecision([current.id], frozen)) return
    setSkipError(null)
    prefetchCards(flow.slice(pos + 1).filter(card => !hiddenIds.has(card.id)).slice(0, 2))
    advance(false)
    void sendApproval(frozen, 'send')
  }

  const restoreSkip = (cardId: string, skipId: string) => {
    const gen = authGen.current
    navigation.current++
    restoringCardIds.current.add(cardId)
    setRestoring(ids => [...ids, skipId])
    void client.restoreSkip(cardId, skipId).then(async () => {
      if (gen !== authGen.current) return
      awaitingList.current.add(skipId)
      restoringCardIds.current.delete(cardId)
      await refreshQueue()
    }).catch(async (err: unknown) => {
      if (gen !== authGen.current) return
      endRestoring([skipId], [cardId])
      if (isAuthError(err)) {
        applyAuthClearIfNeeded(err, 'The card could not be shown again.')
        return
      }
      await refreshQueue()
      if (gen !== authGen.current) return
      if (reviewRef.current.card?.id === cardId) {
        setCardError(errorMessage(err, 'The card could not be shown again.'))
      } else {
        setQueueError(errorMessage(err, 'The card could not be shown again.'))
      }
    })
  }

  const bulkList = liveQueue ? bulkGroups(liveQueue) : []
  const seenBulkEmptyAfterAcceptRef = useRef(false)
  useEffect(() => {
    if (!acceptedThisVisit) {
      seenBulkEmptyAfterAcceptRef.current = false
      return
    }
    if (!liveQueue) return
    if (bulkList.length === 0) {
      seenBulkEmptyAfterAcceptRef.current = true
      return
    }
    if (seenBulkEmptyAfterAcceptRef.current) {
      seenBulkEmptyAfterAcceptRef.current = false
      updateAcceptedThisVisit(false)
    }
  }, [acceptedThisVisit, bulkList.length, liveQueue, updateAcceptedThisVisit])
  const resolvedOpenTopic = openTopic === null
    ? null
    : openTopic !== undefined && bulkList.some(group => group.name === openTopic)
      ? openTopic
      : bulkList[0]?.name ?? null

  useEffect(() => {
    if (!resolvedOpenTopic) {
      if (frozenOpenTopic) setFrozenOpenTopic(null)
      return
    }
    if (frozenOpenTopic?.topic === resolvedOpenTopic) return
    const group = bulkList.find(item => item.name === resolvedOpenTopic)
    if (group && group.cards.length > 0 && (touchedTopicsRef.current.has(group.name) || topicFreezeReady(liveQueue, group))) {
      setFrozenOpenTopic({ topic: group.name, ids: new Set(group.cards.map(c => c.id)) })
    }
  }, [resolvedOpenTopic, bulkList, liveQueue, frozenOpenTopic])

  if (queueError && !liveQueue) {
    return (
      <main>
        {client.sample && <TestRecordsBand />}
        <article className="empty">
          {queueError}
          <br />
          <button
            className="mint"
            type="button"
            onClick={() => {
              setQueueError(null)
              void reloadQueue(setReadingCount).catch((err: unknown) => applyAuthClearIfNeeded(err, 'The review queue could not be read.'))
            }}
          >
            Try again
          </button>
        </article>
      </main>
    )
  }

  if (!liveQueue) {
    return (
      <main>
        {client.sample && <TestRecordsBand />}
        <div className="queue-loading" role="status">
          {readingCount === null ? 'Reading the review queue' : `Reading ${readingCount} ${readingCount === 1 ? 'card' : 'cards'}`}
          <progress aria-label="Reading the review queue" />
        </div>
      </main>
    )
  }

  const failedStartCards: FailedSaveNotice[] = [
    ...failedDecisions(pending).map(entry => ({
      id: `${entry.intent.approveOperationId}:${entry.cardId}`,
      cardId: entry.cardId,
      text: entry.failureKind === 'gone'
        ? `${entry.cardId} is no longer in review`
        : entry.failureKind === 'changed'
          ? `${entry.cardId} changed`
          : undefined,
      ...(entry.failureKind === 'gone' || entry.failureKind === 'changed'
        ? {}
        : { onRetry: () => retryPending(entry, true) }),
    })),
    ...Object.values(failedSnips).map(entry => ({
      id: `snip:${entry.operationId}`,
      cardId: entry.cardId,
      onRetry: () => requestMakeSnip(entry, false),
    })),
  ]

  const acceptedCardIds = new Set(acceptedToday.map(key => key.split(':')[0]!).filter(Boolean))
  const acceptedVersionKeys = new Set(acceptedToday.map(key => {
    const [id = '', cycle = '', pv = ''] = key.split(':')
    return acceptedVersionKey(id, cycle, pv)
  }))
  const savingCardIds = new Set<string>([
    ...savingDecisions(pending).map(entry => entry.cardId),
    ...topicRuns.filter(runActive).flatMap(run => run.cards.map(card => card.id)),
  ])
  const savingCount = savingCardIds.size

  const messageList = messages.length && !skipOpen ? (
    <div className={finished ? 'empty' : 'toast'}>
      {messages.map(line => <MessageLine key={line.id} line={line} dismiss={dismiss} />)}
    </div>
  ) : null

  const singlePending = pending.filter(entry => entry.purpose === 'single')
  const detailPendingBanner = (savingDecisions(singlePending).length > 0 || failedDecisions(singlePending).length > 0) ? (
    <div className="pending-strip">
      <div className="wrap">
        <PendingStatus
          persisted={persisted}
          pending={singlePending}
          onTryAgain={entry => retryPending(entry, false)}
          onLookAgain={lookAgainPending}
        />
      </div>
    </div>
  ) : savingDecisions(pending).length > 0 ? (
    <div className="pending-strip">
      <div className="wrap" aria-live="polite">
        <p className="pending-line">{savingSummary(savingDecisions(pending), persisted)}</p>
      </div>
    </div>
  ) : null

  return (
    <>
      {!current && liveQueue.sample && <TestRecordsBand />}
      {!current && finished ? (() => {
        const saving = savingDecisions(pending)
        const failed = failedDecisions(pending)
        const finishedStatus = saving.length > 0
          ? savingSummary(saving, persisted)
          : skipping.length > 0
            ? 'Saving…'
            : failed.length > 0
              ? `${savedReceipts.length ? `Saved ${savedReceipts.length}. ` : ''}${failed.length} ${failed.length === 1 ? 'card could not be saved.' : 'cards could not be saved.'}`
              : savedReceipts.length > 1
                ? `Saved ${savedReceipts.length} cards.`
                : savedReceipts.length ? `Saved · ${savedReceipts[0]!.text}` : null
        return (
          <main>
            {queueError ? <p role="alert">{queueError}</p> : null}
            {finished.text && <p className="empty" role="status">{finished.text}</p>}
            {finishedStatus && <p className="empty" role="status">{finishedStatus}</p>}
            <PendingStatus
              persisted={persisted}
              pending={pending}
              omitSavingLine
              onTryAgain={entry => retryPending(entry, false)}
              onLookAgain={lookAgainPending}
              className="pending-status pending-queue"
            />
            <button className="btn" type="button" onClick={() => { navigation.current++; setFinished(null); setSavedReceipts([]) }}>Back to queue</button>
          </main>
        )
      })() : null}
      {!current && messageList}
      {!finished ? (
        <QueueView
          answer={liveQueue}
          tab={tab}
          onTab={selectTab}
          acceptedCount={acceptedToday.length}
          sessionTotalCount={sessionTotal}
          onSessionTotalChange={updateSessionTotal}
          savingCount={savingCount}
          savingCardIds={savingCardIds}
          acceptedCardIds={acceptedCardIds}
          acceptedVersionKeys={acceptedVersionKeys}
          failedCards={failedStartCards}
          openTopic={resolvedOpenTopic}
          onToggleTopic={name => {
            if (resolvedOpenTopic) touchedTopicsRef.current.delete(resolvedOpenTopic)
            const nextOpen = resolvedOpenTopic === name ? null : name
            const nextGroup = nextOpen ? bulkList.find(group => group.name === nextOpen) : null
            setFrozenOpenTopic(nextGroup && topicFreezeReady(liveQueue, nextGroup) ? { topic: nextGroup.name, ids: new Set(nextGroup.cards.map(c => c.id)) } : null)
            setOpenTopic(nextOpen)
          }}
          topicTicks={topicTicks}
          onToggleTick={(topicName, cardId) => {
            touchedTopicsRef.current.add(topicName)
            const group = bulkList.find(item => item.name === topicName)
            if (group && group.cards.length > 0 && frozenOpenTopic?.topic !== topicName) {
              setFrozenOpenTopic({ topic: topicName, ids: new Set(group.cards.map(c => c.id)) })
            }
            setTopicTicks(previous => ({
              ...previous,
              [topicName]: { ...previous[topicName], [cardId]: previous[topicName]?.[cardId] === false },
            }))
          }}
          onAcceptTopic={group => acceptTopicGroup(group)}
          acceptLocked={acceptLocked}
          onMakeSnip={card => requestMakeSnip(snipEntryFromTopic(card, newOperationId(), queue?.topics.find(g => g.cards.some(c => c.id === card.id))?.name ?? null), false)}
          onRetrySnip={card => requestMakeSnip(snipEntryFromCard(card, newOperationId()), false)}
          onOpenCard={card => {
            if (!behindListTap.counts()) return
            if (card.group === 'skipped' && card.skipId) {
              restoreSkip(card.id, card.skipId)
              openFlow([{ ...card, group: 'needs_input' }], 0)
              return
            }
            const items = reviewFlow(liveQueue, card.id)
            openFlow(items, items.findIndex(item => item.id === card.id))
          }}
          queueError={queueError}
          onRetryQueue={() => void refreshQueue()}
          restoring={restoring}
          acceptedThisVisit={acceptedThisVisit}
        />
      ) : null}
      {current && !detailReady ? (
        <dialog className="reading" ref={node => { if (node && !node.open) node.showModal() }}
          aria-label={cardError ? cardDisplayTitle({ line: savedLine ?? current.line, preparedTitle: current.preparedTitle, title: current.title }) : 'Loading card'} onCancel={() => {
            closeDetail()
            dropCardHistory()
          }}>
          <nav>
            {liveQueue.sample && <TestRecordsBand />}
            <div className="wrap">
              <small className="top-id">
                {current.id}{(current.topic?.trim() || (current.area && current.area !== 'Not recorded' ? current.area.trim() : '')) ? ` · ${current.topic?.trim() || current.area.trim()}` : ''}
              </small>
              <button type="button" onClick={() => {
                closeDetail()
                dropCardHistory()
              }}>
                Close <Icon id="close" size={16} />
              </button>
            </div>
          </nav>
          {detailPendingBanner}
          {messageList}
          <section className="wrap body">
            <h2>{cardDisplayTitle({ line: savedLine ?? current.line, preparedTitle: current.preparedTitle, title: current.title })}</h2>
            {(() => {
              const loadingHeading = cardDisplayTitle({ line: savedLine ?? current.line, preparedTitle: current.preparedTitle, title: current.title })
              const normLoading = (a?: string | null, b?: string | null) =>
                Boolean(a && b && a.replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim().toLowerCase()
                  === b.replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim().toLowerCase())
              const loadingLead = (current.line && !normLoading(current.line, loadingHeading))
                ? current.line
                : (current.preparedTitle && !normLoading(current.preparedTitle, loadingHeading) ? current.preparedTitle : null)
              return loadingLead ? <p className="lead">{loadingLead}</p> : null
            })()}
            {current.area && current.area !== 'Not recorded' ? (
              <p className="crumb">{current.area} · {current.id}</p>
            ) : (
              <p className="crumb">{current.id}</p>
            )}
            {cardError ? <>
              <p role="alert">{current.readReason ?? cardError}</p>
              <div className="cite">
                <ContextAnchor link={{ label: 'Open in Jira', url: current.cardUrl, unavailableReason: 'Link unavailable' }}
                  onLeave={() => { navigation.current++ }} />
              </div>
            </> : <p className="subtitle" role="status">The details are still loading.</p>}
          </section>
          <footer><div className="wrap">
            {current.destination && <div className="transit">Accepting moves this card to <b>{current.destination}</b></div>}
            {!cardError && actionsEnabled && !modalBusy && current.packetVersion ? (
              <button type="button" className="btn" onClick={runSkipLoading}>
                Skip
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => advance(false)}>
                {cardError && pos + 1 < flow.length ? 'Continue' : !cardError ? 'Skip' : 'Back to queue'}
              </button>
            )}
          </div></footer>
        </dialog>
      ) : null}
      {detailReady && detail ? (
        <DetailView
          key={`detail-${detail.id}-${revision(detail)}`}
          card={detail}
          sample={liveQueue.sample}
          gathering={!fromTopic && (current?.group === 'gathering' || detail.gathering)}
          fromTopic={fromTopic}
          topic={current?.topic ?? queue?.topics.find(g => g.cards.some(c => c.id === current?.id))?.name ?? taken[current?.id ?? '']?.topic ?? snipRequests[current?.id ?? '']?.topic ?? current?.topicName ?? detail.topicName ?? null}
          topicLine={current?.line ?? null}
          actionsEnabled={actionsEnabled}
          actionsNotice={skipBusy ? 'Saving…' : current && restoringCardIds.current.has(current.id) ? 'One moment' : rereadNotice ?? (liveQueue.liveActionsNotice === LIVE_ACTIONS_OFF_MESSAGE ? null : liveQueue.liveActionsNotice)}
          changedMeanwhile={changedMeanwhile && !hiddenIds.has(detail.id)}
          stagedApproval={stagedApproval}
          restore={restore}
          place={reopenAt.current?.cardId === detail.id && reopenAt.current.revision === revision(detail) ? reopenAt.current : null}
          busy={modalBusy}
          actionError={cardError}
          receiptMessage={messageList}
          pendingBanner={detailPendingBanner}
          sessionAutoplay={clipSessionStarted}
          onPlaybackStarted={() => setClipSessionStarted(true)}
          soundMuted={soundMuted}
          onSoundChange={updateSoundMuted}
          onClose={() => {
            closeDetail()
            dropCardHistory()
          }}
          onSkip={() => { if (actionsEnabled && !modalBusy) runSkip('later', null) }}
          onSendBack={() => {
            if (actionsEnabled && !modalBusy) {
              navigation.current++
              setSkipError(null)
              setSkipOpen(true)
            }
          }}
          onStageApproval={() => { navigation.current++; setStagedApproval(true) }}
          onApprove={() => {
            if (approveTap.counts()) runApprove()
          }}
          onMakeSnip={() => requestMakeSnip(snipEntryFromCard({
            id: detail.id,
            title: cardDisplayTitle({ line: current?.line ?? detail.line ?? savedLine, preparedTitle: detail.preparedTitle, title: detail.title }),
            line: current?.line ?? detail.line ?? savedLine ?? null,
            preparedTitle: detail.preparedTitle,
            cardUrl: detail.cardLink.url,
            destination: detail.destination,
            reviewCycleId: detail.reviewCycleId,
            resultVersion: detail.resultVersion,
            packetVersion: detail.packetVersion,
            liveActionAllowed: current?.liveActionAllowed,
            area: detail.area,
          }, newOperationId()), true)}
          onOpenEvidence={() => { navigation.current++ }}
          onLeaveForEvidence={(snapshot) => {
            navigation.current++
            saveReturnState({
              ...readingPlace(),
              cardId: detail.id,
              recording: snapshot.recording,
              playback: snapshot.playback,
              chapterId: snapshot.chapterId,
              timeS: snapshot.timeS,
              playing: snapshot.playing,
              sample: liveQueue.sample,
              selectedIds: [],
              flowIds: flow.map(card => card.id),
              revision: revision(detail),
            })
          }}
          onRestoreUsed={onRestoreUsed}
        />
      ) : null}
      {skipOpen && detailReady && detail ? (
        <SkipSheet
          key={`skip-${detail.id}`}
          busy={modalBusy}
          error={skipError}
          initialNote={draftFor(detail.id, detail.packetVersion)}
          onNoteChange={note => saveDraft(detail.id, detail.packetVersion, note)}
          onCancel={() => {
            setSkipOpen(false)
            leaveOverlay()
          }}
          onSendBack={note => {
            runSkip('request_changes', note)
          }}
        />
      ) : null}
    </>
  )
}
