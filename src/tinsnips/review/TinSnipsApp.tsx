import { queueView, readView, type View } from './queueViewModel'
import { APPROVAL_UNDO_MS } from '../../shared/tinsnipsApi'
import { useAppBadge, waitingCount } from './appBadge'
import { QualityPage } from './QualityPage'
import { FeedbackContext } from './Feedback'
import { VoiceWarning } from './VoiceFeedback'
import { FeedbackQueue } from './feedbackQueue'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { ApprovalCancelled, SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveProgress, type TinSnipsClient } from './client'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { Icon } from './icons'
import { errorMessage, neverArrived, newOperationId, NOT_READ } from './operationId'
import { PendingStatus } from './PendingStatus'
import {
  acceptedVersionKey,
  approvalItem,
  isDurableAccept,
  isDurableDecision,
  mergePending,
  readStorageList,
  clearPendingAndAccepted,
  completeList,
  failedDecisions,
  hiddenDecisionIds,
  incompleteRun,
  pendingStoreKey,
  readAcceptedToday,
  readLocalPendingDecisions,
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
import { cardDisplayTitle, emptyQueue, individualCards, initialQueueTab, needsInput, preparingCards, readingTopics, recommended, refreshFlow, reviewFlow } from './queue'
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
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicGroup } from './types'
import { clearTakenOut, readTakenOut, stillTakenOut, takenOutDetail, takenOutRecord, topicCard, withTakenOut, writeTakenOut, type TakenOut } from './takenOut'
import { ignoreKeyRepeat, useTapGuard } from './tapGuard'
import './tinsnips.css'

const RETRY_MS = 30_000
const PREPARING_POLL_MS = 5_000
const REFRESHING_POLL_MS = 2_000
const IDLE_POLL_MS = 3_000
const OFFLINE = 'No connection. Decisions are paused.'
const CHECKING_LIST = 'Checking the list before you can decide.'
const LIST_NOT_REFRESHED = 'Could not refresh the list.'

function queueReadErrorMessage(err: unknown): string {
  if (neverArrived(err)) return NOT_READ
  if (err instanceof Error && err.message === NOT_READ) return NOT_READ
  return LIST_NOT_REFRESHED
}
const cardOpenInAnswer = (answer: QueueAnswer, cardId: string) =>
  answer.cards.some(card => card.id === cardId) || answer.topics.some(group => group.cards.some(card => card.id === cardId))
const topicFreezeReady = (answer: QueueAnswer | null, group: TopicGroup) =>
  Boolean(answer && !answer.refreshing && !answer.topicsReading && !group.reading && group.cards.length > 0)

function approvalIds(): ApproveIntent {
  return { selectionOperationId: newOperationId(), approveOperationId: newOperationId() }
}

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

function readSavedTab(sample: boolean): QueueTab | null {
  try {
    const raw = sessionStorage.getItem(tabStoreKey(sample))
    return raw === 'single' || raw === 'prep' || raw === 'bulk' ? raw : null
  } catch {
    return null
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
      {line.persistent && <button type="button" onKeyDown={ignoreKeyRepeat} onClick={() => dismiss(line)}>Close</button>}
    </div>
  )
}

const onQualityPage = () => new URLSearchParams(window.location.search).has('quality')

export function TinSnipsApp({ client }: { client: TinSnipsClient }) {
  const guardTap = useTapGuard()
  const [quality, setQuality] = useState(onQualityPage)
  useEffect(() => {
    const navigate = () => setQuality(onQualityPage())
    window.addEventListener('popstate', navigate)
    return () => window.removeEventListener('popstate', navigate)
  }, [])
  const feedback = useMemo(() => new FeedbackQueue(client.sample), [client.sample])
  useEffect(() => feedback.start(), [feedback])
  return <FeedbackContext.Provider value={feedback}>{
    quality ? <QualityPage sample={client.sample} /> : <div onClickCapture={guardTap}><Review client={client} feedback={feedback} /></div>
  }</FeedbackContext.Provider>
}

function Review({ client, feedback }: { client: TinSnipsClient; feedback: FeedbackQueue }) {
  const warning = <VoiceWarning queue={feedback} />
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
  const [listReady, setListReady] = useState(false)
  const [queueError, setQueueError] = useState<string | null>(null)
  const [cardError, setCardError] = useState<string | null>(null)
  const [skipError, setSkipError] = useState<string | null>(null)
  const [tab, setTab] = useState<QueueTab | null>(() => readSavedTab(client.sample))
  const selectTab = useCallback((next: QueueTab) => {
    setTab(next)
    try { sessionStorage.setItem(tabStoreKey(client.sample), next) } catch {}
  }, [client.sample])
  const [openTopic, setOpenTopic] = useState<string | null | undefined>(undefined)
  const [frozenOpenTopic, setFrozenOpenTopic] = useState<{ topic: string; ids: Set<string> } | null>(null)
  const touchedTopicsRef = useRef(new Set<string>())
  const viewKey = ['tinsnips.view', client.sample ? 'sample' : 'live', queue?.reviewerId ?? ''].join('.')
  const [choice, setChoice] = useState<{ key: string; value: View }>()
  const view = useMemo(() => choice?.key === viewKey ? choice.value : readView(viewKey), [viewKey, choice])
  const order = useRef<Map<string, number> | undefined>(undefined)
  const changeView = (value: View) => {
    order.current = undefined
    setOpenTopic(undefined)
    setFrozenOpenTopic(null)
    touchedTopicsRef.current.clear()
    setChoice({ key: viewKey, value })
    try { localStorage.setItem(viewKey, JSON.stringify(value)) } catch { /* Keep the session view. */ }
  }
  const tickKey = client.sample ? 'tinsnips.topicTicks.sample' : 'tinsnips.topicTicks'
  const [topicTicks, setTopicTicks] = useState<Record<string, Record<string, boolean>>>(() => {
    try { return JSON.parse(sessionStorage.getItem(tickKey) ?? '{}') ?? {} } catch { return {} }
  })
  const saveTicks = (next: typeof topicTicks) => {
    setTopicTicks(next)
    try {
      if (Object.keys(next).length) sessionStorage.setItem(tickKey, JSON.stringify(next))
      else sessionStorage.removeItem(tickKey)
    } catch {}
  }
  const [clipSessionStarted, setClipSessionStarted] = useState(false)
  const [soundMuted, setSoundMuted] = useState<boolean>(() => {
    try { return localStorage.getItem('tinsnips.soundMuted') === '1' } catch { return false }
  })
  const updateSoundMuted = (muted: boolean) => {
    setSoundMuted(muted)
    try { localStorage.setItem('tinsnips.soundMuted', muted ? '1' : '0') } catch {}
  }
  const [flow, setFlow] = useState<QueueCard[]>([])
  const [pos, setPos] = useState(0)
  const [opened, setOpened] = useState<CardAnswer | null>(null)
  const loaded = opened?.card ?? null
  const [skipOpen, setSkipOpen] = useState(false)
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
  const setDetail = (answer: CardAnswer | null) => {
    const card = answer?.card ?? null
    const shown = shownDetail.current
    shownDetail.current = card
    setOpened(answer)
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
  const [authRefused, setAuthRefused] = useState(false)
  const authRefusedRef = useRef(false)
  const pendingRef = useRef(pending)
  const updatePending = (change: (current: PendingDecision[]) => PendingDecision[]) => {
    const next = mergePending(change(pendingRef.current), readLocalPendingDecisions(client.sample), pendingRef.current)
    const written = writePendingDecisions(client.sample, next)
    pendingRef.current = next
    setPersisted(written)
    setPending(next)
  }
  const replacePendingEntries = (targets: PendingDecision[], build: (entry: PendingDecision) => PendingDecision | null) => {
    const keys = new Set(targets.map(t => `${t.cardId}:${t.intent.approveOperationId}`))
    updatePending(list => list.flatMap(item =>
      keys.has(`${item.cardId}:${item.intent.approveOperationId}`) ? (build(item) ?? []) : item))
  }
  const replacePendingEntry = (entry: PendingDecision, next: PendingDecision | null) =>
    replacePendingEntries([entry], () => next)

  const updateSnips = (change: (current: Record<string, SnipRequestEntry>) => Record<string, SnipRequestEntry>) => {
    const next = change(snipRef.current)
    if (JSON.stringify(next) === JSON.stringify(snipRef.current)) return
    snipRef.current = next
    writeSnipRequests(client.sample, next)
    setSnipRequests(next)
  }

  const currentHiddenIds = () =>
    hiddenDecisionIds(pendingRef.current, reviewRef.current.skipping, new Set(Object.keys(changedRefusedRef.current)))

  const refusalKey = client.sample ? 'tinsnips.refused.sample' : 'tinsnips.refused'
  const [changedRefused, setChangedRefused] = useState<Record<string, number>>(() => {
    try { return JSON.parse(sessionStorage.getItem(refusalKey) ?? '{}') ?? {} } catch { return {} }
  })
  const changedRefusedRef = useRef(changedRefused)
  const saveRefusals = useCallback((next: Record<string, number>) => {
    changedRefusedRef.current = next
    setChangedRefused(next)
    try {
      if (Object.keys(next).length) sessionStorage.setItem(refusalKey, JSON.stringify(next))
      else sessionStorage.removeItem(refusalKey)
    } catch {}
  }, [refusalKey])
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
    saveRefusals(next)
  }, [saveRefusals])

  const startDecision = (ids: string[], decisions: PendingDecision[] = []) => {
    const hidden = currentHiddenIds()
    if (ids.some(id => hidden.has(id))) return false
    const idSet = new Set(ids)
    const hasReplaced = failedDecisions(pendingRef.current).some(entry => idSet.has(entry.cardId))
    if (!decisions.length && !hasReplaced) return true
    updatePending(list => [
      ...list.filter(entry => !(idSet.has(entry.cardId) && entry.state === 'failed')),
      ...decisions,
    ])
    return true
  }
  const inFlightApprovals = useRef(new Set<string>())
  const [savedReceipts, setSavedReceipts] = useState<Array<{ id: string; text: string }>>([])
  const [finished, setFinished] = useState<{ navigation?: number; text?: string } | null>(null)
  const [restoring, setRestoring] = useState<string[]>([])
  const restoringCardIds = useRef(new Set<string>())
  const current = flow[pos] ?? null
  const skipBusy = Boolean(current && skipping.includes(current.id))
  const modalBusy = skipBusy
  const reviewRef = useRef({ card: current, flow, skipping, skipOpen, finished })
  reviewRef.current = { card: current, flow, skipping, skipOpen, finished }
  const leavingHistory = useRef(false)
  const hiddenIds = useMemo(() =>
    hiddenDecisionIds(pending, skipping, new Set(Object.keys(changedRefused))), [pending, skipping, changedRefused])

  const liveQueue = useMemo(() => {
    if (!queue) return null
    return withPending(withTakenOut(withSnipRequests(queue, snipRequests), taken), hiddenIds, pending)
  }, [queue, snipRequests, taken, hiddenIds, pending])
  const model = useMemo(() => {
    if (!liveQueue) return null
    const result = queueView(liveQueue, view, order.current)
    // Never add a newly arrived card to an already inspected selection.
    if (frozenOpenTopic) result.bulk = result.bulk.map(group => group.name !== frozenOpenTopic.topic
      ? group : { ...group, cards: group.cards.filter(card => frozenOpenTopic.ids.has(card.id)) })
      .filter(group => group.cards.length)
    return result
  }, [liveQueue, view, frozenOpenTopic])
  useEffect(() => {
    if (!model || !liveQueue || liveQueue.refreshing || readingTopics(liveQueue) || !listReady) return
    const ranks = order.current ?? new Map<string, number>()
    const cards = [...model.bulk, ...model.single, ...model.arrange(preparingCards(liveQueue))].flatMap(group => group.cards as { id: string }[])
    for (const card of cards) if (!ranks.has(card.id)) ranks.set(card.id, ranks.size)
    order.current = ranks
  }, [model, liveQueue, listReady])
  const bulkList = model?.bulk ?? []
  const singleList = model?.single.flatMap(group => group.cards) ?? []
  const ticksByCard = Object.assign({}, ...Object.values(topicTicks)) as Record<string, boolean>

  const offline = navigator.onLine === false
  const connectionNotice = offline ? OFFLINE
    : listReady ? null : queueError ?? CHECKING_LIST
  const listNotice = connectionNotice ?? queueError
  useAppBadge(
    listReady && !client.sample ? queue : null, pending,
    liveQueue ? preparingCards(liveQueue).map(card => card.id) : [],
    authRefused && !client.sample,
  )

  const fromTopic = Boolean(current && taken[current.id])
  const currentTopicCard = fromTopic ? topicCard(queue, current?.id) : undefined
  const savedLine = current ? (taken[current.id]?.line ?? snipRequests[current.id]?.line ?? current.line ?? undefined) : undefined
  const detail = useMemo(() => loaded && currentTopicCard?.id === loaded.id ? takenOutDetail(loaded, currentTopicCard)
    : loaded && savedLine && loaded.id === current?.id ? { ...loaded, line: savedLine, title: savedLine, preparedTitle: null } : loaded, [loaded, currentTopicCard, savedLine, current?.id])
  const rereadNotice = !fromTopic || currentTopicCard ? null
    : queue?.topicUnread?.some(card => card.id === current?.id) ? 'This card could not be read just now. The page tries again.'
    : 'This card is being read again.'
  const cardActions = (card: QueueCard | null) => {
    if (!liveQueue || (card && hiddenIds.has(card.id))) return false
    if (card && restoringCardIds.current.has(card.id)) return false
    if (liveQueue.sample) return true
    if (!card || !liveQueue.liveActionsEnabled || opened?.card.id !== card.id || !opened.liveActionsEnabled) return false
    const queued = queue?.cards.find(item => item.id === card.id)
    return (queued ?? topicCard(queue, card.id))?.liveActionAllowed === true
  }
  const detailNotice = detail && detail.id === current?.id ? detail.liveActionsNotice : null
  const actionsEnabled = !connectionNotice && !detailNotice && !current?.skipId && current?.group !== 'skipped' && (!fromTopic || Boolean(currentTopicCard)) && cardActions(current)
  const detailReady = Boolean(detail && current && detail.id === current.id)
  const versionReloadFor = useRef<string | null>(null)
  const restored = useRef(false)
  const returning = useRef<ReturnType<typeof loadReturnState>>(null)
  const reopenAt = useRef<ReturnType<typeof loadReturnState>>(null)
  const onRestoreUsed = useCallback(() => setRestore(null), [])
  const detailCache = useRef(new Map<string, CardAnswer>())
  const cardLoads = useRef(new Map<string, Promise<CardAnswer>>())
  const prefetched = useRef(new Set<string>())

  const fetchCard = (cardId: string, fresh = false, prefetch = false) => {
    const request = prefetch ? client.loadCard(cardId, false, true) : client.loadCard(cardId, fresh)
    const pendingLoad = request.finally(() => {
      if (cardLoads.current.get(cardId) === pendingLoad) cardLoads.current.delete(cardId)
    })
    cardLoads.current.set(cardId, pendingLoad)
    return pendingLoad
  }
  const cachedDetail = (row: QueueCard) => {
    const cached = detailCache.current.get(row.id)
    return cached && !versionsDiffer(row, cached.card) ? cached : null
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

  const recoveringList = useRef(false)
  const listIsFresh = useRef(false)
  const applyQueue = (next: QueueAnswer, fresh = false) => {
    setAuthRefused(false)
    if (recoveringList.current && next.refreshing) {
      if (authRefused) setQueueError(CHECKING_LIST)
      setLookAgain(count => count + 1)
      return
    }
    recoveringList.current = false
    setQueueError(null)
    setListReady(navigator.onLine !== false)
    listIsFresh.current = fresh
    const complete = completeList(next, fresh)
    const pendingList = reconcileSaved(pendingRef.current, next, fresh)
    if (pendingList !== pendingRef.current && (pendingList.length !== pendingRef.current.length || pendingList.some((item, i) => item !== pendingRef.current[i]))) {
      updatePending(() => pendingList)
    }
    const open = reviewRef.current.card
    if (Object.keys(changedRefusedRef.current).length > 0) {
      const takenMs = next.takenAt ? Date.parse(next.takenAt) : Number.NaN
      if (complete && Number.isFinite(takenMs)) {
        let modified = false
        const nextChanged = { ...changedRefusedRef.current }
        for (const [cardId, afterMs] of Object.entries(nextChanged)) {
          if (takenMs > afterMs) {
            delete nextChanged[cardId]
            modified = true
          }
        }
        if (modified) saveRefusals(nextChanged)
      }
    }
    if (complete) {
      updateTaken(saved => stillTakenOut(saved, next, hiddenDecisionIds(pendingList, [])))
      updateSnips(saved => stillSnipRequested(saved, next))
    }
    if (!next.refreshing || !emptyQueue(next)) writeCachedQueue(next)
    queueRef.current = next
    setQueue(next)
    const visible = withPending(withTakenOut(withSnipRequests(next, snipRef.current), takenRef.current), currentHiddenIds(), pendingRef.current)
    const initial = initialQueueTab(visible)
    if (initial) setTab(current => current === 'prep' && !preparingCards(visible).length && !visible.pendingRemakes?.length
      && individualCards(visible).length ? 'single' : current ?? initial)
    if (open) setFlow(items => refreshFlow(items, open, visible, complete))
  }

  const queueRead = useRef(0)
  const queueLoadInFlight = useRef<Promise<QueueAnswer> | null>(null)
  const reloadQueue = async (onCount?: (count: number) => void, wait = false) => {
    const gen = authGen.current
    const read = ++queueRead.current
    while (queueLoadInFlight.current) {
      await queueLoadInFlight.current.catch(() => null)
      if (gen !== authGen.current) return null as unknown as QueueAnswer
    }
    const active = wait ? client.loadQueue(onCount, true) : client.loadQueue(onCount)
    queueLoadInFlight.current = active
    let next: QueueAnswer
    try {
      next = await active
    } catch (err) {
      if (gen === authGen.current && read === queueRead.current) {
        markQueueReadFailed(err)
      }
      throw err
    } finally {
      if (queueLoadInFlight.current === active) queueLoadInFlight.current = null
    }
    if (gen !== authGen.current || read !== queueRead.current) return next
    applyQueue(next, !next.refreshing)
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
    restoringCardIds.current.clear()
    snipsInFlight.current.clear()
    inFlightApprovals.current.clear()
    order.current = undefined
    touchedTopicsRef.current.clear()
    clearCachedQueue(client.sample)
    clearTakenOut(client.sample)
    clearSnipRequests(client.sample)
    clearPendingAndAccepted(client.sample)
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
    const kept = mergePending(readLocalPendingDecisions(client.sample), pendingRef.current.filter(isDurableDecision))
    pendingRef.current = kept
    setPending(kept)
    acceptedRef.current = []
    setAcceptedToday([])
    setSessionTotal(0)
    setAcceptedThisVisit(false)
    setDrafts({})
    saveTicks({})
    setFrozenOpenTopic(null)
    setOpenTopic(undefined)
    saveRefusals({})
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
      authRefusedRef.current = true
      setListReady(false)
      setAuthRefused(true)
      clearDeviceReviewState()
    }
    setQueueError(errorMessage(err, fallback))
  }
  const markQueueReadFailed = (err: unknown, retryLater = false) => {
    recoveringList.current = true
    setListReady(false)
    setQueueError(queueReadErrorMessage(err))
    if (retryLater) setLookAgain(count => count + 1)
  }
  const refreshQueue = () => reloadQueue().catch((err: unknown) => {
    if (isAuthError(err)) applyAuthClearIfNeeded(err, LIST_NOT_REFRESHED)
    else markQueueReadFailed(err)
    return null
  })

  const [lookAgain, setLookAgain] = useState(0)
  const retryList = Boolean(!listReady && queueError && !authRefused)
  const firstRead = Boolean(liveQueue && readingTopics(liveQueue) && emptyQueue(liveQueue))
  const hasPreparing = Boolean(liveQueue && preparingCards(liveQueue).length > 0)
  useEffect(() => {
    if ((!queue && !retryList) || initialRead.current !== client) return
    const reading = queue && readingTopics(queue)
    const unreadTopics = Boolean(queue?.topicUnread?.length)
    const delay = retryList ? IDLE_POLL_MS : firstRead ? 400 : reading || queue?.refreshing ? REFRESHING_POLL_MS : unreadTopics ? RETRY_MS : hasPreparing ? PREPARING_POLL_MS : IDLE_POLL_MS
    let currentView = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer) clearTimeout(timer)
      if (!currentView || document.visibilityState !== 'visible') return
      timer = setTimeout(look, delay)
    }
    const look = () => {
      if (!currentView) return
      if (document.visibilityState !== 'visible') return
      if (queueLoadInFlight.current) {
        void queueLoadInFlight.current.catch(() => null).finally(() => {
          if (currentView) schedule()
        })
        return
      }
      const gen = authGen.current
      const read = ++queueRead.current
      const active = client.loadQueue()
      queueLoadInFlight.current = active
      void active.then(next => {
        if (!currentView || gen !== authGen.current || read !== queueRead.current) return
        applyQueue(next, !next.refreshing)
      }).catch((err: unknown) => {
        if (!currentView || gen !== authGen.current) return
        if (isAuthError(err)) {
          applyAuthClearIfNeeded(err, LIST_NOT_REFRESHED)
          return
        }
        markQueueReadFailed(err, true)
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
      look()
    }
    schedule()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      currentView = false
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [client, queue, hasPreparing, firstRead, lookAgain, retryList])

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
          waiting: waitingCount(previous, ids),
          needs: needsInput(cards).length,
          recommended: recommended(cards).length,
        },
      }
    })
  }

  const markAccepted = (entries: PendingDecision[]) => {
    const key = (entry: PendingDecision) => acceptedKey(entry.cardId, entry.item.reviewCycleId, entry.item.packetVersion, entry.intent.approveOperationId)
    const fresh = entries.filter(entry => !acceptedRef.current.includes(key(entry)))
    if (!fresh.length) return
    const next = recordAcceptedToday(client.sample, acceptedRef.current, fresh.map(key))
    acceptedRef.current = next
    setAcceptedToday(next)
    updateAcceptedThisVisit(true)
    markHandled(fresh.map(entry => entry.cardId))
  }

  const rememberCard = (answer: CardAnswer) => {
    detailCache.current.set(answer.card.id, answer)
  }

  const reloadCard = async (cardId: string) => {
    const gen = authGen.current
    const answer = await fetchCard(cardId, true)
    const card = answer.card
    if (gen !== authGen.current) return { card, replaced: false }
    rememberCard(answer)
    const replaced = reviewRef.current.card?.id === cardId && setDetail(answer)
    return { card, replaced }
  }

  const reloadBoth = async (cardId: string) => {
    const gen = authGen.current
    const next = await reloadQueue()
    if (gen !== authGen.current) throw new Error(LIST_NOT_REFRESHED)
    const { card, replaced } = await reloadCard(cardId)
    const fresh = next.cards.find((item) => item.id === cardId) ?? null
    return { card, differ: replaced || versionsDiffer(fresh, card) }
  }

  useEffect(() => {
    initialRead.current = client
    const gen = authGen.current
    const read = ++queueRead.current
    const active = client.loadQueue(queue ? undefined : setReadingCount)
    queueLoadInFlight.current = active
    void active.then(next => {
      if (gen !== authGen.current || read !== queueRead.current) return
      applyQueue(next)
    }).catch((err: unknown) => {
      if (gen !== authGen.current) return
      if (isAuthError(err)) applyAuthClearIfNeeded(err, 'The review queue could not be read.')
      else markQueueReadFailed(err, true)
    }).finally(() => {
      if (queueLoadInFlight.current === active) queueLoadInFlight.current = null
    })
  }, [client])

  const nextTopicName = (currentName: string, groups: TopicGroup[]): string | null => {
    const idx = groups.findIndex(group => group.name === currentName)
    const after = groups.find((group, i) => i > idx && group.cards.length > 0)
    if (after) return after.name
    const before = groups.find((group, i) => i !== idx && group.cards.length > 0)
    return before?.name ?? null
  }

  const acceptTopicGroup = (group: TopicGroup) => {
    if (!liveQueue || connectionNotice) return
    const ticks = ticksByCard
    const chosen = group.cards.filter(card => ticks[card.id] !== false)
    const left = group.cards.filter(card => ticks[card.id] === false)
    if (!chosen.length) return
    if (!(liveQueue.sample || (liveQueue.liveActionsEnabled && chosen.every(card => card.liveActionAllowed)))) return

    updateAcceptedThisVisit(true)

    navigation.current++
    if (left.length) takeOut(left)
    const remaining = { ...ticksByCard }
    for (const card of group.cards) delete remaining[card.id]
    saveTicks({ cards: remaining })

    const allGroups = bulkList
    touchedTopicsRef.current.delete(group.name)
    setFrozenOpenTopic(null)
    setOpenTopic(nextTopicName(group.name, allGroups))
    try { window.scrollTo(0, 0) } catch { /* jsdom has no scroll */ }

    const intent = approvalIds()
    const snapshotId = liveQueue.snapshotId
    const purpose = chosen[0]?.purpose ?? 'topic'
    const now = Date.now()
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false
    const decisions: PendingDecision[] = chosen.map(card => ({
      cardId: card.id,
      cardTitle: card.line || card.title,
      destination: card.destination,
      sample: liveQueue.sample,
      snapshotId,
      purpose,
      item: { ...approvalItem(card), reviewCycleId: card.reviewCycleId ?? '' },
      runId: intent.approveOperationId,
      intent,
      createdAt: now,
      state: 'saving',
      ...(offline ? { waitingOffline: true } : { sent: true }),
    }))
    if (startDecision(chosen.map(card => card.id), decisions)) {
      void sendApproval(decisions, 'send')
    }
  }

  const sendMakeSnip = (entry: SnipRequestEntry) => {
    if (!client.makeSnip || snipsInFlight.current.has(entry.operationId)) return
    const gen = authGen.current
    snipsInFlight.current.add(entry.operationId)
    void client.makeSnip({
      cardId: entry.cardId,
      reviewCycleId: entry.reviewCycleId,
      snipVersion: entry.snipVersion,
      resultVersion: entry.resultVersion || undefined,
      packetVersion: entry.packetVersion || undefined,
      operationId: entry.operationId,
    }).then(result => {
      if (gen !== authGen.current) return
      updateSnips(saved => saved[entry.cardId]
        ? { ...saved, [entry.cardId]: { ...saved[entry.cardId]!, state: result.state, snipReadyAt: result.snipReadyAt, snipStep: result.snipStep, confirmed: true } }
        : saved)
      void refreshQueue()
    }).catch((err: unknown) => {
      if (gen !== authGen.current) return
      if (isAuthError(err)) {
        applyAuthClearIfNeeded(err, 'Could not request Snip.')
        return
      }
      updateSnips(({ [entry.cardId]: _reverted, ...rest }) => rest)
      if (err instanceof SelectionChanged) {
        forgetCard(entry.cardId)
        markChangedRefused([entry.cardId], err.recordedAt)
        addMessage(`${entry.cardId} changed`)
      } else setFailedSnips(prev => ({ ...prev, [entry.cardId]: entry }))
      void refreshQueue()
    }).finally(() => {
      if (gen === authGen.current) snipsInFlight.current.delete(entry.operationId)
    })
  }

  const requestMakeSnip = (entry: SnipRequestEntry, fromDetail = false) => {
    if (!liveQueue || connectionNotice) return
    setFailedSnips(({ [entry.cardId]: _gone, ...rest }) => rest)
    const persistedEntry: SnipRequestEntry = {
      ...entry,
      confirmed: !client.makeSnip,
    }
    updateSnips(saved => ({ ...saved, [entry.cardId]: persistedEntry }))
    if (fromDetail) {
      closeDetail()
      dropCardHistory()
    } else if (openTopic) {
      const allGroups = bulkList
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
    if (liveQueue.manualSnips) {
      requestAnimationFrame(() => document.getElementById('notice')?.scrollIntoView?.({ block: 'nearest' }))
    }
    sendMakeSnip(persistedEntry)
  }

  const resumeRef = useRef<() => void>(() => {})

  useEffect(() => {
    detailCache.current = new Map()
    cardLoads.current = new Map()
    prefetched.current = new Set()
    authRefusedRef.current = false
    setAuthRefused(false)
    setTab(readSavedTab(client.sample) ?? (liveQueue?.sample === client.sample ? initialQueueTab(liveQueue) : null))
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false
    const stored = readPendingDecisions(client.sample).map(entry => {
      const normalized = entry.failureKind === 'uncertain' && entry.state === 'failed' && client.followOperation
        ? { ...entry, state: 'saving' as const } : entry
      if (offline && (!normalized.action || normalized.action === 'approve') && normalized.state === 'saving') {
        return { ...normalized, waitingOffline: !normalized.sent, lost: Boolean(normalized.sent) }
      }
      return normalized
    })
    pendingRef.current = stored
    setPending(stored)
    const snips = readSnipRequests(client.sample)
    snipRef.current = snips
    setSnipRequests(snips)
    const acc = readAcceptedToday(client.sample)
    acceptedRef.current = acc
    setAcceptedToday(acc)
    setAcceptedThisVisit(readAcceptedThisVisit(client.sample))
    resumeRef.current()
    for (const entry of stored) {
      if ((entry.action === 'skip' || entry.action === 'send_back') && (entry.state === 'saving' || entry.failureKind === 'uncertain')) {
        void sendApproval([entry], 'restore')
      }
    }
    for (const entry of Object.values(snips)) {
      if (entry.state === 'preparing' && entry.confirmed !== true && client.makeSnip) {
        sendMakeSnip(entry)
      }
    }
    const onOffline = () => {
      queueRead.current++
      recoveringList.current = true
      setListReady(false)
      setQueueError(OFFLINE)
    }
    const onOnline = () => {
      if (authRefusedRef.current) return
      resumeRef.current()
      void refreshQueue()
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (authRefusedRef.current) {
        authRefusedRef.current = false
        if (!queueRef.current) void refreshQueue()
      }
      resumeRef.current()
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key !== pendingStoreKey(client.sample)) return
      const localOpen = readLocalPendingDecisions(client.sample)
      const previous = readStorageList(client.sample, () => event.oldValue)
      const tabOnly = pendingRef.current.filter(entry => !isDurableDecision(entry))
      const next = mergePending(tabOnly, mergePending(localOpen, pendingRef.current.filter(isDurableDecision), previous))
      pendingRef.current = next
      setPending(next)
      if (!authRefusedRef.current) resumeRef.current()
      if (queueRef.current) void refreshQueue()
    }
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('storage', onStorage)
    return () => {
      authGen.current += 1
      initialRead.current = null
      inFlightApprovals.current.clear()
      snipsInFlight.current.clear()
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('storage', onStorage)
    }
  }, [client])

  const prefetchCards = useCallback(async (cards: QueueCard[]) => {
    const gen = authGen.current
    const loadOne = async (card: QueueCard) => {
      if (gen !== authGen.current || cardLoads.current.has(card.id)) return
      const version = card.id + selectionVersion(card)
      const cached = detailCache.current.get(card.id)
      if (prefetched.current.has(version) && cached && !versionsDiffer(card, cached.card)) return
      prefetched.current.add(version)
      try {
        const answer = await fetchCard(card.id, false, true)
        if (gen !== authGen.current || versionsDiffer(card, answer.card)) return
        rememberCard(answer)
        if (card.poster) new Image().src = card.poster
      } catch (err: unknown) {
        if (gen !== authGen.current) return
        if (isAuthError(err)) {
          applyAuthClearIfNeeded(err, 'The review queue could not be read.')
        }
      }
    }
    await Promise.all(cards.map(loadOne))
  }, [client])

  useEffect(() => {
    if (!liveQueue) return
    if (!current) {
      const ahead = singleList
        .filter(card => card.group !== 'skipped' && !hiddenIds.has(card.id))
        .slice(0, 2)
      void prefetchCards(ahead)
      return
    }
    const ahead = flow.slice(pos + 1).filter(card => !hiddenIds.has(card.id)).slice(0, 3)
    void prefetchCards(ahead)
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
    if (!detail || detail.id !== current?.id) return
    const waitingForClip = detail.snipVersion === 'unknown' && !client.sample
    if (!waitingForClip && detail.reviewRun.state !== 'running') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      try {
        const answer = await fetchCard(detail.id, waitingForClip)
        if (cancelled) return
        const card = answer.card
        rememberCard(answer)
        if (setDetail(answer)) setChangedMeanwhile(true)
        if (card.reviewRun.state !== 'running' && !(waitingForClip && card.snipVersion === 'unknown')) {
          if (!waitingForClip) await refreshQueue()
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
  }, [client, current?.id, detail?.id, detail?.reviewRun.state, detail?.packetVersion, detail?.snipVersion])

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
        rememberCard(answer)
        const replaced = setDetail(answer)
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
    if (current && restoringCardIds.current.has(current.id)) return
    if (!current?.id) {
      setDetail(null)
      return
    }
    const cardId = current.id
    const gen = authGen.current
    let cancelled = false
    const cached = cachedDetail(current)
    if (cached) {
      const saved = returning.current
      if (saved?.cardId === cardId && saved.revision === revision(cached.card)) {
        setRestore(saved)
        returning.current = null
      }
      setDetail(cached)
    }
    void fetchCard(cardId, Boolean(cached) || !current.ownerNote).then(async (answer) => {
      if (cancelled || gen !== authGen.current) return
      const card = answer.card
      rememberCard(answer)
      const saved = returning.current
      returning.current = null
      let changed = Boolean(cached && revision(cached.card) !== revision(card))
      if (saved?.cardId === cardId) {
        if (saved.revision === revision(card)) setRestore(saved)
        else changed = true
      }
      const replaced = setDetail(answer)
      const queued = reviewRef.current.card
      if (queued && versionsDiffer(queued, card)) {
        setChangedMeanwhile(true)
        if (versionReloadFor.current !== cardId) {
          versionReloadFor.current = cardId
          const again = await reloadBoth(cardId)
          if (cancelled || gen !== authGen.current) return
          const restoreChanged = Boolean(saved?.cardId === cardId && saved.revision !== revision(again.card))
          const cachedChanged = Boolean(cached && revision(cached.card) !== revision(again.card))
          setChangedMeanwhile(restoreChanged || cachedChanged || again.differ)
          return
        }
      }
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
      const kept = cachedDetail(current)
      if (kept && setDetail(kept)) setChangedMeanwhile(true)
      if (!kept) setCardError(errorMessage(err, 'Could not load this card.'))
    })
    return () => {
      cancelled = true
    }
  }, [client, current?.id])

  const listScroll = useRef(0)

  const openFlow = (cards: QueueCard[], index: number) => {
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
    setDetail(cachedDetail(target))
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
    setDetail(cachedDetail(nextCard))
    return true
  }

  const guardSend = (): boolean => {
    if (!detailReady || !detail || !current || detail.id !== current.id) return false
    if (versionsDiffer(current, detail)) {
      setChangedMeanwhile(true)
      const gen = authGen.current
      void reloadBoth(current.id).catch((err: unknown) => {
        if (gen !== authGen.current) return
        if (isAuthError(err)) applyAuthClearIfNeeded(err, 'Could not refresh this card.')
        else setCardError(errorMessage(err, 'Could not refresh this card.'))
      })
      return false
    }
    return true
  }

  const openGroup = (opId: string) => pendingRef.current.filter(item =>
    item.intent.approveOperationId === opId && isDurableAccept(item)
    && item.failureKind !== 'changed' && item.failureKind !== 'gone')

  const settleApprovals = (currentTargets: PendingDecision[], nextReceipts: CardReceipt[]) => {
    const acceptedEntries: PendingDecision[] = []
    const changedIds: string[] = []
    let changedAt: string | undefined
    const resolvedMap = new Map<string, PendingDecision>()
    for (const target of currentTargets) {
      const item = nextReceipts.find(receipt => receipt.id === target.cardId)
      if (item?.result === 'accepted') {
        if (takenRef.current[item.id]) putBack(item.id)
        if (snipRef.current[item.id]) updateSnips(({ [item.id]: _gone, ...rest }) => rest)
        acceptedEntries.push(target)
        resolvedMap.set(target.cardId, { ...target, state: 'saved', lost: false, waitingOffline: false })
        continue
      }
      const changed = item?.result === 'skipped' && !isUnreadFailureReason(item?.reason)
      const uncertain = !item || item.result === 'uncertain'
      if (!uncertain) forgetCard(target.cardId)
      if (changed) {
        changedIds.push(target.cardId)
        if (item?.recordedAt) changedAt = item.recordedAt
      }
      resolvedMap.set(target.cardId, {
        ...target,
        state: 'failed',
        lost: false,
        waitingOffline: false,
        error: item?.reason ?? `Approval result: ${item?.result ?? 'uncertain'}.`,
        failureKind: changed ? 'changed' : uncertain ? 'uncertain' : 'retryable',
      })
    }
    if (acceptedEntries.length) {
      markAccepted(acceptedEntries)
      if (currentTargets.length === 1 && !currentTargets[0]!.runId) {
        setSavedReceipts(prev => [...prev, { id: acceptedEntries[0]!.cardId, text: `${acceptedEntries[0]!.cardId} accepted.` }])
      }
    }
    if (changedIds.length) markChangedRefused(changedIds, changedAt)
    replacePendingEntries(currentTargets, entry => resolvedMap.get(entry.cardId) ?? entry)
    return resolvedMap
  }

  const sendApproval = async (decisions: PendingDecision[], mode: 'send' | 'restore' | 'check', retry?: PendingDecision) => {
    const decision = retry ? decisions.find(entry => entry.cardId === retry.cardId) : decisions[0]
    if (!decision) return
    let opId = decision.intent.approveOperationId
    if (inFlightApprovals.current.has(opId)) return
    const action = decision.action ?? 'approve'
    const isSkip = action === 'skip' || action === 'send_back'
    const offlineNow = () => typeof navigator !== 'undefined' && navigator.onLine === false
    if (!isSkip && offlineNow()) {
      replacePendingEntries(decisions, entry => ({
        ...entry,
        waitingOffline: !entry.sent,
        lost: Boolean(entry.sent),
      }))
      return
    }
    inFlightApprovals.current.add(opId)
    const gen = authGen.current
    const hadBeenSentBefore = mode !== 'send' && decisions.some(entry => entry.sent)
    const onProgress = (progress: ApproveProgress) => {
      if (gen !== authGen.current) return
      updatePending(list => list.map(entry =>
        entry.intent.approveOperationId === opId && entry.state === 'saving'
          ? { ...entry, lost: progress.lost, deliveringNote: progress.deliveringNote }
          : entry,
      ))
    }
    const callSkip = (intent: ApproveIntent) => client.skip({
      cardId: decision.item.id,
      reviewCycleId: decision.item.reviewCycleId,
      textVersion: decision.item.textVersion,
      snipVersion: decision.item.snipVersion,
      resultVersion: decision.item.resultVersion,
      verdictAt: decision.item.verdictAt,
      commentMarks: decision.item.commentMarks,
      packetVersion: decision.item.packetVersion,
      path: action === 'send_back' ? 'request_changes' : 'later',
      note: decision.skipNote ?? null,
      operationId: intent.approveOperationId,
    }, onProgress).then(receipt => [receipt])

    let confirmedNotSaved = retry?.failureKind === 'retryable'
    let checkedReceipt: CardReceipt | undefined
    let currentTargets = decisions
    try {
      let nextReceipts: CardReceipt[] | null = null
      if (mode !== 'send') {
        if (!client.followOperation) {
          if (isSkip && mode === 'restore') return
          if (hadBeenSentBefore) throw new UnknownOutcome('The result is not known yet.')
        } else {
          nextReceipts = await client.followOperation(opId, onProgress, !isSkip, mode === 'check')
          if (gen !== authGen.current) return
          // A local Undo can remove an offline approval during this lookup.
          if (decision.intent.undoUntil && !openGroup(opId).length) return
        }
        if (!nextReceipts && isSkip && mode === 'restore') {
          replacePendingEntry(decision, { ...decision, state: 'failed', failureKind: 'missing', error: 'Not saved yet.' })
          return
        }
        checkedReceipt = nextReceipts?.find(item => item.id === decision.cardId)
        if (nextReceipts && !isSkip) {
          const settled = settleApprovals(openGroup(opId), nextReceipts)
          if (mode !== 'check' || settled.get(decision.cardId)?.failureKind !== 'retryable') {
            void refreshQueue()
            return
          }
          confirmedNotSaved = true
          currentTargets = [decision]
          nextReceipts = null
        } else if (mode === 'check' && checkedReceipt?.result === 'failed') {
          confirmedNotSaved = true
          nextReceipts = null
        }
      }
      if (!nextReceipts) {
        if (confirmedNotSaved) {
          let freshQ: QueueAnswer | undefined
          try {
            freshQ = await client.loadQueue(undefined, true)
          } catch (err: unknown) {
            if (isAuthError(err)) throw err
            if (gen !== authGen.current) return
            markQueueReadFailed(err, true)
          }
          if (gen !== authGen.current) return
          if (!freshQ || freshQ.refreshing) {
            replacePendingEntry(decision, {
              ...decision, state: 'failed', failureKind: 'retryable', error: checkedReceipt?.reason || retry?.error,
            })
            return
          }
          if (!isSkip && completeList(freshQ, true) && !cardOpenInAnswer(freshQ, decision.cardId)) {
            replacePendingEntry(decision, {
              ...decision,
              state: 'failed',
              failureKind: 'gone',
              error: `${decision.cardId} is no longer in review`,
              lost: false,
              waitingOffline: false,
            })
            return
          }
          const freshTopicCard = topicCard(freshQ, decision.cardId)
          const freshQueueCard = freshQ.cards.find(card => card.id === decision.cardId)
          if ((decision.purpose === 'topic' || decision.purpose === 'batch') && (!freshTopicCard || freshQueueCard?.snipState)) {
            forgetCard(decision.cardId)
            replacePendingEntry(decision, {
              ...decision,
              state: 'failed',
              lost: false,
              waitingOffline: false,
              error: `${decision.cardId} changed`,
              failureKind: 'changed',
            })
            void refreshQueue()
            return
          }
          // Keep decision.item (exact tapped packetVersion & reviewCycleId); never adopt a newer queue version without review.
          const freshSnapshotId = freshQ.snapshotId
          const freshIntent = approvalIds()
          const updated: PendingDecision = {
            ...decision,
            runId: undefined,
            snapshotId: freshSnapshotId,
            intent: freshIntent,
            state: 'saving',
            sent: true,
            waitingOffline: false,
            createdAt: Date.now(),
            lost: false,
            error: undefined,
            failureKind: undefined,
          }
          replacePendingEntry(decision, updated)
          inFlightApprovals.current.delete(opId)
          opId = freshIntent.approveOperationId
          inFlightApprovals.current.add(opId)
          currentTargets = [updated]
          nextReceipts = isSkip
            ? await callSkip(freshIntent)
            : await client.approve([updated.item], freshSnapshotId, freshIntent, updated.purpose, onProgress)
          if (gen !== authGen.current) return
        } else {
          if (!isSkip && currentTargets.some(entry => !entry.sent || entry.waitingOffline)) {
            const marked = currentTargets.map(entry => ({ ...entry, sent: true, waitingOffline: false }))
            replacePendingEntries(currentTargets, entry => ({ ...entry, sent: true, waitingOffline: false }))
            currentTargets = marked
          }
          nextReceipts = isSkip
            ? await callSkip(decision.intent)
            : await client.approve(
              currentTargets.map(entry => entry.item),
              decision.snapshotId,
              decision.intent,
              decision.purpose,
              onProgress,
            )
          if (gen !== authGen.current) return
        }
      }
      if (gen !== authGen.current) return
      if (isSkip) {
        const target = currentTargets[0]!
        const item = nextReceipts.find(receipt => receipt.id === target.cardId)
        if (item?.result === 'skipped') {
          if (action === 'send_back') {
            clearDraft(target.cardId)
            if (snipRef.current[item.id]) updateSnips(({ [item.id]: _gone, ...rest }) => rest)
            markHandled([item.id])
            if (claimSentBackNotice(client.sample, `${target.intent.approveOperationId}:${target.cardId}`)) {
              const text = `${item.id} sent back.`
              if (reviewRef.current.finished) setFinished({ text })
              else addMessage(text)
            }
          } else {
            putBack(target.cardId)
          }
          replacePendingEntry(target, { ...target, state: 'saved', skipNote: null })
          void refreshQueue()
          return
        }
        const uncertain = !item || item.result === 'uncertain'
        replacePendingEntry(target, {
          ...target,
          state: 'failed',
          lost: false,
          error: item?.reason ?? 'Skip was refused.',
          failureKind: uncertain ? 'uncertain' : 'retryable',
        })
        void refreshQueue()
        return
      }

      settleApprovals(openGroup(opId), nextReceipts)
      void refreshQueue()
    } catch (err: unknown) {
      if (gen !== authGen.current) return
      if (err instanceof ApprovalCancelled) {
        replacePendingEntries(currentTargets, () => null)
        void refreshQueue()
        return
      }
      if (isAuthError(err)) {
        applyAuthClearIfNeeded(err, isSkip ? 'Skip was refused.' : 'Approval was refused.')
        return
      }
      if (err instanceof SelectionChanged) {
        for (const target of currentTargets) forgetCard(target.cardId)
        markChangedRefused(currentTargets.map(target => target.cardId), err.recordedAt)
        replacePendingEntries(currentTargets, entry => ({
          ...entry,
          state: 'failed',
          lost: false,
          waitingOffline: false,
          error: err.detail ?? 'This card changed. Take a fresh look before you decide.',
          failureKind: 'changed',
        }))
        void refreshQueue()
        return
      }
      const unknown = err instanceof UnknownOutcome
      if (!isSkip && (neverArrived(err) || (unknown && offlineNow()))) {
        const lostAfterSend = hadBeenSentBefore || unknown || !offlineNow()
        replacePendingEntries(currentTargets, entry => ({
          ...entry,
          state: 'saving',
          sent: lostAfterSend ? entry.sent : false,
          waitingOffline: !lostAfterSend,
          lost: lostAfterSend,
        }))
        return
      }
      const msg = errorMessage(err, isSkip ? 'Skip was refused.' : 'Approval was refused.')
      replacePendingEntries(currentTargets, entry => ({
        ...entry,
        state: 'failed',
        lost: false,
        waitingOffline: false,
        error: msg,
        failureKind: unknown ? 'uncertain' : isSkip && mode === 'send' ? undefined : 'missing',
      }))
      if (!unknown) void refreshQueue()
    } finally {
      if (gen === authGen.current) inFlightApprovals.current.delete(opId)
    }
  }

  resumeRef.current = () => {
    if (authRefusedRef.current) return
    const open = pendingRef.current.filter(entry => (!entry.action || entry.action === 'approve') && entry.state === 'saving')
    const groups = new Map<string, PendingDecision[]>()
    for (const entry of open) {
      const id = entry.intent.approveOperationId
      groups.set(id, [...(groups.get(id) ?? []), entry])
    }
    for (const entries of groups.values()) {
      void sendApproval(entries, 'restore')
    }
  }

  const undoCards = useRef(new Map<string, QueueCard[]>())
  const [undoTime, setUndoTime] = useState(Date.now)
  const undoable = pending.filter(entry => entry.state === 'saving' && (entry.intent.undoUntil ?? 0) > undoTime)
  const expires = Math.min(...undoable.map(entry => entry.intent.undoUntil!))
  useEffect(() => {
    if (!Number.isFinite(expires)) return
    const timer = setTimeout(() => {
      setUndoTime(Date.now())
      for (const entry of undoable) if (entry.intent.undoUntil! <= Date.now()) undoCards.current.delete(entry.intent.approveOperationId)
    }, Math.max(0, expires - Date.now()))
    return () => clearTimeout(timer)
  }, [expires])

  const undoAccept = async (entry: PendingDecision) => {
    const id = entry.intent.approveOperationId
    const cards = undoCards.current.get(id)
    const latest = openGroup(id)[0]
    if (!latest || !client.undoApproval) return
    try {
      if (latest.sent) await client.undoApproval(id)
      replacePendingEntry(entry, null)
      undoCards.current.delete(id)
      if (cards) openFlow(cards, cards.findIndex(card => card.id === entry.cardId))
      void refreshQueue()
      addMessage(entry.cardId + ' acceptance cancelled.')
    } catch {
      addMessage('Could not confirm Undo. Check the decision status.')
    }
  }

  const runApprove = (undo = false) => {
    if (!liveQueue || !detail || !current || !detailReady || detail.id !== current.id) return
    if (!actionsEnabled || detail.gathering || detail.stale || detail.hold) return
    if (!detail.destination) {
      setCardError(detail.finding.questionIncomplete ? QUESTION_INCOMPLETE : (detail.approvalBlocker ?? 'Accept card is off because the next Jira step is missing.'))
      return
    }
    if (!guardSend()) return
    updateAcceptedThisVisit(true)
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false
    const frozen: PendingDecision = {
      cardId: detail.id,
      cardTitle: cardDisplayTitle({ line: savedLine ?? detail.line, preparedTitle: detail.preparedTitle, title: detail.title }),
      destination: detail.destination,
      sample: liveQueue.sample,
      snapshotId: liveQueue.snapshotId,
      purpose: fromTopic ? 'topic' : 'single',
      item: { ...approvalItem(detail), reviewCycleId: detail.reviewCycleId },
      intent: { ...approvalIds(), ...(undo && client.undoApproval ? { undoUntil: Date.now() + APPROVAL_UNDO_MS } : {}) },
      createdAt: Date.now(),
      state: 'saving',
      ...(offline ? { waitingOffline: true } : { sent: true }),
    }
    if (!startDecision([detail.id], [frozen])) return
    if (frozen.intent.undoUntil) undoCards.current.set(frozen.intent.approveOperationId, flow)
    advance(true)
    void sendApproval([frozen], 'send')
  }

  const retryPending = connectionNotice ? undefined : (entry: PendingDecision) => {
    if (navigator.onLine === false) return
    const match = pendingRef.current.find(item =>
      item.cardId === entry.cardId && item.intent.approveOperationId === entry.intent.approveOperationId)
    if (!match || inFlightApprovals.current.has(match.intent.approveOperationId)) return
    if (incompleteRun(match)) {
      lookAgainPending(match)
      return
    }
    navigation.current++
    const retryKind = match.failureKind
    const checkFirst = Boolean(client.followOperation) && !(retryKind === 'missing' && match.purpose === 'single' && !match.action)
    const groupTargets = retryKind !== 'retryable' && isDurableAccept(match)
      ? openGroup(match.intent.approveOperationId) : [match]
    const updatedTargets = groupTargets.map(target => ({
      ...target,
      state: 'saving' as const,
      createdAt: Date.now(),
      error: undefined,
      failureKind: undefined,
      lost: false,
      waitingOffline: false,
    }))
    replacePendingEntries(groupTargets, item => updatedTargets.find(u => u.cardId === item.cardId) ?? item)
    void sendApproval(updatedTargets, checkFirst ? 'check' : 'send', match)
    if (current?.id === match.cardId) {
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
    const request = reloadQueue(undefined, true)
    const read = queueRead.current
    void request.then(next => {
      const stillPending = pendingRef.current.some(item =>
        item.cardId === entry.cardId && item.intent.approveOperationId === entry.intent.approveOperationId)
      if (gen !== authGen.current || navigation.current !== opened || queueRead.current !== read || !stillPending) return
      const { cardId, cardTitle } = entry
      if (next.refreshing) {
        report(`Could not open ${cardTitle}. Please look again.`)
        return
      }
      if (changedRefusedRef.current[cardId]) {
        const copy = { ...changedRefusedRef.current }
        delete copy[cardId]
        saveRefusals(copy)
      }
      const topic = topicCard(next, cardId)
      if (topic) takeOut([topic])
      const hydrated = withPending(withTakenOut(withSnipRequests(next, snipRef.current), takenRef.current), currentHiddenIds())
      const flowItems = reviewFlow(hydrated, cardId, queueView(hydrated, view, order.current).single.flatMap(group => group.cards))
      const items = flowItems.length ? flowItems : hydrated.cards.filter(card => card.id === cardId)
      const index = items.findIndex(card => card.id === cardId)
      if (index < 0) {
        const gone = completeList(next, true) && !topic && !next.cards.some(card => card.id === cardId)
        if (gone && !incompleteRun(entry)) replacePendingEntry(entry, null)
        const message = gone ? `${cardTitle} is no longer in the review queue.` : `Could not open ${cardTitle}. Please look again.`
        report(message)
        return
      }
      forgetCard(cardId)
      openFlow(items, index)
      replacePendingEntry(entry, null)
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
    if (!liveQueue || !actionsEnabled || modalBusy || !detail || !current || (path === 'request_changes' && !note?.trim())) return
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
    if (!startDecision([detail.id], [frozen])) return
    setSkipError(null)
    if (action === 'send_back') setSkipOpen(false)
    prefetchCards(flow.slice(pos + 1).filter(card => !hiddenIds.has(card.id)).slice(0, 2))
    advance(false)
    void sendApproval([frozen], 'send')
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
    if (!startDecision([current.id], [frozen])) return
    setSkipError(null)
    prefetchCards(flow.slice(pos + 1).filter(card => !hiddenIds.has(card.id)).slice(0, 2))
    advance(false)
    void sendApproval([frozen], 'send')
  }

  const restoreSkip = (cardId: string, skipId: string) => {
    const gen = authGen.current
    navigation.current++
    forgetCard(cardId)
    restoringCardIds.current.add(cardId)
    setRestoring(ids => [...ids, skipId])
    void client.restoreSkip(cardId, skipId).then(async () => {
      if (gen !== authGen.current) return
      updatePending(list => list.filter(entry => entry.action !== 'skip' || entry.intent.approveOperationId !== skipId))
      const [next, { card }] = await Promise.all([reloadQueue(), reloadCard(cardId)])
      if (gen !== authGen.current || reviewRef.current.card?.id !== cardId) return
      const topic = topicCard(next, cardId)
      if (topic && !next.refreshing) takeOut([topic])
      const row = next.cards.find(item => item.id === cardId)
      if (row && versionsDiffer(row, card)) await reloadCard(cardId)
    }).catch(async (err: unknown) => {
      if (gen !== authGen.current) return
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
    }).finally(() => {
      if (gen !== authGen.current) return
      restoringCardIds.current.delete(cardId)
      setRestoring(ids => ids.filter(id => id !== skipId))
    })
  }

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
    if (group && group.cards.length > 0 && touchedTopicsRef.current.has(group.name)) {
      setFrozenOpenTopic({ topic: group.name, ids: new Set(group.cards.map(c => c.id)) })
    }
  }, [resolvedOpenTopic, bulkList, liveQueue, frozenOpenTopic])

  if (queueError && !liveQueue) {
    return (
      <main>
        {client.sample && <TestRecordsBand />}
        {warning}
        <article className="empty">
          {listNotice}
          <br />
          <button
            className="mint"
            type="button"
            onKeyDown={ignoreKeyRepeat}
            onClick={() => {
              authRefusedRef.current = false
              resumeRef.current()
              void reloadQueue(setReadingCount).catch((err: unknown) => applyAuthClearIfNeeded(err, 'The review queue could not be read.'))
            }}
          >
            Try again
          </button>
        </article>
        <PendingStatus
          persisted={persisted}
          pending={pending}
          omitSavingLine={authRefused}
          authRefused={authRefused}
          onTryAgain={retryPending}
          onLookAgain={lookAgainPending}
          className="pending-status pending-queue"
        />
      </main>
    )
  }

  if (!liveQueue) {
    return (
      <main>
        {client.sample && <TestRecordsBand />}
        {warning}
        <div className="queue-loading" role="status">
          {offline ? OFFLINE : readingCount === null ? 'Reading the review queue' : `Reading ${readingCount} ${readingCount === 1 ? 'card' : 'cards'}`}
          <progress aria-label="Reading the review queue" />
        </div>
      </main>
    )
  }

  const failedStartCards: FailedSaveNotice[] = Object.values(failedSnips).map(entry => ({
    id: `snip:${entry.operationId}`,
    cardId: entry.cardId,
    onRetry: () => requestMakeSnip(entry, false),
  }))

  const acceptedCardIds = new Set(acceptedToday.map(key => key.split(':')[0]!).filter(Boolean))
  const acceptedVersionKeys = new Set(acceptedToday.map(key => {
    const [id = '', cycle = '', pv = ''] = key.split(':')
    return acceptedVersionKey(id, cycle, pv)
  }))
  const savingCardIds = new Set<string>(savingDecisions(pending).map(entry => entry.cardId))
  const savingCount = savingCardIds.size
  const showQueuePending = savingDecisions(pending).some(entry => entry.waitingOffline || entry.lost)
    || (!persisted && savingDecisions(pending).length > 0)
    || failedDecisions(pending).length > 0
  const queuePendingNotice = showQueuePending ? (
    <PendingStatus
      persisted={persisted}
      pending={pending}
      omitSavingLine={persisted && savingDecisions(pending).every(entry => !entry.waitingOffline && !entry.lost)}
      authRefused={authRefused}
      onTryAgain={retryPending}
      onLookAgain={lookAgainPending}
      className="pending-status pending-queue"
    />
  ) : null

  const messageList = <>
    {warning}
    {messages.length && !skipOpen ? (
      <div className={finished ? 'empty' : 'toast'}>
        {messages.map(line => <MessageLine key={line.id} line={line} dismiss={dismiss} />)}
      </div>
    ) : null}
  </>

  const undoButtons = undoable.map(entry => (
    <button type="button" className="undo-approval" key={entry.intent.approveOperationId}
      onKeyDown={ignoreKeyRepeat} onClick={() => void undoAccept(entry)}>Undo Accept · {entry.cardId}</button>
  ))
  const singlePending = pending.filter(entry => !entry.runId && !undoable.includes(entry))
  const detailPendingBanner = (undoable.length || savingDecisions(singlePending).length > 0 || failedDecisions(singlePending).length > 0) ? (
    <div className="pending-strip">
      <div className="wrap">
        {undoButtons}
        <PendingStatus
          persisted={persisted}
          pending={singlePending}
          onTryAgain={retryPending}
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
      {!current && undoButtons}
      {!current && finished && liveQueue.sample && <TestRecordsBand />}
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
            {listNotice ? <p role="alert">{listNotice}</p> : null}
            {finished.text && <p className="empty" role="status">{finished.text}</p>}
            {finishedStatus && <p className="empty" role="status">{finishedStatus}</p>}
            <PendingStatus
              persisted={persisted}
              pending={pending}
              omitSavingLine
              onTryAgain={retryPending}
              onLookAgain={lookAgainPending}
              className="pending-status pending-queue"
            />
            <button className="btn" type="button" onKeyDown={ignoreKeyRepeat} onClick={() => {
              navigation.current++
              setFinished(null)
              setSavedReceipts([])
            }}>Back to queue</button>
          </main>
        )
      })() : null}
      {!current && messageList}
      {!finished ? (
        <QueueView
          answer={liveQueue}
          model={model ?? undefined}
          currentId={current?.id}
          view={view}
          onChangeView={changeView}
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
          pendingNotice={current ? null : queuePendingNotice}
          openTopic={resolvedOpenTopic}
          onToggleTopic={name => {
            if (resolvedOpenTopic) touchedTopicsRef.current.delete(resolvedOpenTopic)
            const nextOpen = resolvedOpenTopic === name ? null : name
            const nextGroup = nextOpen ? bulkList.find(group => group.name === nextOpen) : null
            setFrozenOpenTopic(nextGroup && topicFreezeReady(liveQueue, nextGroup) ? { topic: nextGroup.name, ids: new Set(nextGroup.cards.map(c => c.id)) } : null)
            setOpenTopic(nextOpen)
          }}
          topicTicks={{ cards: ticksByCard }}
          onToggleTick={(topicName, cardId) => {
            // An initial partial list can be re-ranked when the remaining groups arrive.
            setOpenTopic(topicName)
            touchedTopicsRef.current.add(topicName)
            const group = bulkList.find(item => item.name === topicName)
            if (group && group.cards.length > 0 && frozenOpenTopic?.topic !== topicName) {
              setFrozenOpenTopic({ topic: topicName, ids: new Set(group.cards.map(c => c.id)) })
            }
            saveTicks({ cards: { ...ticksByCard, [cardId]: ticksByCard[cardId] === false } })
          }}
          onAcceptTopic={acceptTopicGroup}
          decisionsPaused={Boolean(connectionNotice)}
          onMakeSnip={(card, topic) => requestMakeSnip(snipEntryFromTopic(card, newOperationId(), topic), false)}
          onRetrySnip={card => requestMakeSnip(snipEntryFromCard(card, newOperationId()), false)}
          onOpenCard={card => {
            if (card.group === 'skipped' && card.skipId) {
              if (connectionNotice) return
              restoreSkip(card.id, card.skipId)
            }
            const items = reviewFlow(liveQueue, card.id, singleList)
            openFlow(items, items.findIndex(item => item.id === card.id))
          }}
          queueError={listNotice}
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
              <button type="button" onKeyDown={ignoreKeyRepeat} onClick={() => {
                closeDetail()
                dropCardHistory()
              }}>
                Close <Icon id="close" size={16} />
              </button>
            </div>
          </nav>
          {detailPendingBanner}
          {connectionNotice && <p role="alert">{connectionNotice}</p>}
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
            {current.ownerNote && !cardError ? (
              <div className="owner-note">
                <div><strong>You asked</strong><p>{current.ownerNote.askedFor}</p></div>
                <div><strong>You got</strong><p>{current.ownerNote.got}</p></div>
                {current.ownerNote.lookingAt && <div><strong>You are looking at</strong><p>{current.ownerNote.lookingAt}</p></div>}
                {current.ownerNote.notPerfect && <div><strong>Doubt</strong><p>{current.ownerNote.notPerfect}</p></div>}
              </div>
            ) : null}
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
              <button type="button" className="btn" onKeyDown={ignoreKeyRepeat} onClick={runSkipLoading}>
                Skip
              </button>
            ) : (
              <button type="button" className="btn" onKeyDown={ignoreKeyRepeat} onClick={() => advance(false)}>
                {pos + 1 < flow.length ? 'Continue' : 'Back to queue'}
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
          actionsNotice={connectionNotice ?? (skipBusy ? 'Saving…' : current && restoringCardIds.current.has(current.id) ? 'One moment' : rereadNotice ?? detailNotice ?? (liveQueue.sample || liveQueue.liveActionsEnabled ? null : liveQueue.liveActionsNotice))}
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
          onSkip={() => runSkip('later', null)}
          onSendBack={() => {
            if (actionsEnabled && !modalBusy) {
              navigation.current++
              setSkipError(null)
              setSkipOpen(true)
            }
          }}
          onStageApproval={() => { navigation.current++; setStagedApproval(true) }}
          onApprove={runApprove}
          onMakeSnip={() => requestMakeSnip(snipEntryFromCard({
            id: detail.id,
            title: cardDisplayTitle({ line: current?.line ?? detail.line ?? savedLine, preparedTitle: detail.preparedTitle, title: detail.title }),
            line: current?.line ?? detail.line ?? savedLine ?? null,
            preparedTitle: detail.preparedTitle,
            cardUrl: detail.cardLink.url,
            destination: detail.destination,
            reviewCycleId: detail.reviewCycleId,
            snipVersion: detail.snipVersion,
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
      {skipOpen && actionsEnabled && detailReady && detail ? (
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
          onSendBack={note => runSkip('request_changes', note)}
        />
      ) : null}
    </>
  )
}
