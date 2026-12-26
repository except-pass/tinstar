import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { LIVE_ACTIONS_OFF_MESSAGE } from '../../shared/tinsnipsApi'
import { BatchDialog } from './BatchDialog'
import { progressSentence, TopicDialog } from './TopicDialog'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveProgress, type TinSnipsClient } from './client'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { errorMessage, newOperationId } from './operationId'
import { PendingStatus } from './PendingStatus'
import {
  completeList,
  failedDecisions,
  readPendingDecisions,
  hiddenDecisionIds,
  savingDecisions,
  savingSummary,
  selectionVersion,
  reconcileSaved,
  withPending,
  writePendingDecisions,
  type PendingDecision,
} from './pendingDecisions'
import { ContextAnchor } from './links'
import { QueueView } from './QueueView'
import { needsInput, recommended, refreshFlow, reviewFlow } from './queue'
import { clearReturnState, loadReturnState, readingPlace, saveReturnState } from './returnState'
import { TestRecordsBand } from './TestRecordsBand'
import { SkipSheet } from './SkipSheet'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, QueueFilter, TopicGroup } from './types'
import { readTakenOut, stillTakenOut, takenOutDetail, takenOutRecord, topicCard, withTakenOut, writeTakenOut, type TakenOut } from './takenOut'
import { forgetRun, runActive, storedRuns, storeRun, type TopicRun } from './topicRuns'
import { useTapGuard } from './tapGuard'
import './tinsnips.css'

const RETRY_MS = 30_000
const LIST_NOT_REFRESHED = 'Could not refresh the list.'

function intentFor<T>(ref: { current: { key: string; value: T } | null }, input: unknown, create: () => T) {
  const key = JSON.stringify(input)
  if (ref.current?.key !== key) ref.current = { key, value: create() }
  return ref.current.value
}

function approvalIds(): ApproveIntent {
  return { selectionOperationId: newOperationId(), approveOperationId: newOperationId() }
}

const approvalItem = (card: QueueCard | CardDetail) => ({
  resultVersion: card.resultVersion, textVersion: card.textVersion, commentMarks: card.commentMarks ?? [],
  id: card.id, packetVersion: card.packetVersion!, destination: card.destination,
  verdictAt: card.verdictAt ?? null, ownerQuestion: card.ownerQuestion ?? null,
})
const revision = (card: CardDetail) => card.revision ?? card.packetVersion

function versionsDiffer(queueCard: QueueCard | null, detail: CardDetail | null): boolean {
  if (!queueCard?.packetVersion || !detail) return false
  return selectionVersion(detail) !== selectionVersion({ ...queueCard, reviewCycleId: queueCard.reviewCycleId ?? detail.reviewCycleId })
}

function cardMissing(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'status' in err && (err as { status?: number }).status === 404)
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
  const [queue, setQueue] = useState<QueueAnswer | null>(null)
  const [taken, setTaken] = useState<TakenOut>(() => readTakenOut(client.sample))
  const takenRef = useRef(taken)
  const [readingCount, setReadingCount] = useState<number | null>(null)
  const initialRead = useRef<TinSnipsClient | null>(null)
  const [queueError, setQueueError] = useState<string | null>(null)
  const [cardError, setCardError] = useState<string | null>(null)
  const [skipError, setSkipError] = useState<string | null>(null)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [flow, setFlow] = useState<QueueCard[]>([])
  const [pos, setPos] = useState(0)
  const [loaded, setLoaded] = useState<CardDetail | null>(null)
  const [skipOpen, setSkipOpen] = useState(false)
  const [batch, setBatch] = useState<{ cards: QueueCard[]; snapshotId: string } | null>(null)
  /** The open topic list, with the lines and the snapshot that it was opened with. */
  const [topic, setTopic] = useState<{ group: TopicGroup; snapshotId: string; view: string; runId?: string } | null>(null)
  const [topicRuns, setTopicRuns] = useState<TopicRun[]>([])
  const [topicTicks, setTopicTicks] = useState<Record<string, Record<string, boolean>>>({})
  const [selection, setSelection] = useState<Record<string, string | null> | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const addMessage = useCallback((text: string, persistent = false) => {
    const line = { id: crypto.randomUUID(), text, persistent }
    setMessages(lines => [...lines, line])
  }, [])
  const dismiss = useCallback((line: Message) => setMessages(lines => lines.filter(item => item !== line)), [])
  const [refreshing, setRefreshing] = useState(false)
  const [receipts, setReceipts] = useState<CardReceipt[] | null>(null)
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
  const [skipping, setSkipping] = useState<string[]>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [pending, setPending] = useState<PendingDecision[]>(() => readPendingDecisions(client.sample))
  const navigation = useRef(0)
  const [persisted, setPersisted] = useState(true)
  const pendingRef = useRef(pending)
  const updatePending = (change: (current: PendingDecision[]) => PendingDecision[]) => {
    const next = change(pendingRef.current)
    pendingRef.current = next
    setPersisted(writePendingDecisions(client.sample, next))
    setPending(next)
  }
  const replacePending = (id: string, next: PendingDecision | null) =>
    updatePending(list => list.flatMap(entry => entry.intent.approveOperationId === id ? next ?? [] : entry))
  const startDecision = (ids: string[], decision?: PendingDecision) => {
    const hidden = currentHiddenIds()
    if (ids.some(id => hidden.has(id))) return false
    const replaced = failedDecisions(pending).filter(entry => ids.includes(entry.cardId))
      .map(entry => entry.intent.approveOperationId)
    if (!decision && !replaced.length) return true
    updatePending(list => {
      const kept = list.filter(entry => !replaced.includes(entry.intent.approveOperationId))
      return decision ? [...kept, decision] : kept
    })
    return true
  }
  const inFlightApprovals = useRef(new Set<string>())
  const [savedReceipts, setSavedReceipts] = useState<Array<{ id: string; text: string }>>([])
  const [finished, setFinished] = useState<{ navigation?: number; text?: string; later?: { cardId: string; skipId: string } } | null>(null)
  const [restoring, setRestoring] = useState<string[]>([])
  /** Restored on the server, but not yet seen in a new list. */
  const awaitingList = useRef(new Set<string>())
  const current = flow[pos] ?? null
  const skipBusy = Boolean(current && skipping.includes(current.id))
  const modalBusy = batchBusy || skipBusy
  const reviewRef = useRef({ card: current, flow, skipping, skipOpen, finished })
  reviewRef.current = { card: current, flow, skipping, skipOpen, finished }
  const currentHiddenIds = () => hiddenDecisionIds(pendingRef.current, reviewRef.current.skipping)
  const leavingHistory = useRef(false)
  const hiddenIds = useMemo(() => hiddenDecisionIds(pending, skipping), [pending, skipping])
  const liveQueue = useMemo(() => queue && withPending(withTakenOut(queue, taken), hiddenIds), [queue, taken, hiddenIds])
  const fromTopic = Boolean(current && taken[current.id])
  const currentTopicCard = fromTopic ? topicCard(queue, current?.id) : undefined
  // What the server says about a card in a topic is put over it here, at each showing, and kept nowhere.
  const savedLine = current ? taken[current.id]?.line : undefined
  const detail = useMemo(() => loaded && currentTopicCard?.id === loaded.id ? takenOutDetail(loaded, currentTopicCard)
    : loaded && savedLine && loaded.id === current?.id ? { ...loaded, title: savedLine } : loaded, [loaded, currentTopicCard, savedLine, current?.id])
  const rereadNotice = !fromTopic || currentTopicCard ? null
    : queue?.topicUnread?.some(card => card.id === current?.id) ? 'This card could not be read just now. The page tries again.'
    : 'This card is being read again.'
  const cardActions = (card: QueueCard | CardDetail | null) => {
    if (!liveQueue || (card && hiddenIds.has(card.id))) return false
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
  const skipIntent = useRef<{ key: string; value: string } | null>(null)
  const refreshIntent = useRef<{ key: string; value: string } | null>(null)
  const batchIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const topicIntents = useRef(new Map<string, { current: { key: string; value: ApproveIntent } | null }>())
  const runsUnderWay = useRef(new Set<string>())
  const versionReloadFor = useRef<string | null>(null)
  const restored = useRef(false)
  const returning = useRef<ReturnType<typeof loadReturnState>>(null)
  /** Where the card opens again. Not state: React may show the card before a state that was set together with it. */
  const reopenAt = useRef<ReturnType<typeof loadReturnState>>(null)
  const onRestoreUsed = useCallback(() => setRestore(null), [])
  const detailCache = useRef(new Map<string, CardDetail>())
  const cardLoads = useRef(new Map<string, Promise<CardAnswer>>())
  const prefetched = useRef(new Set<string>())

  /** `fresh` waits for a new read. Otherwise the server may answer with the last copy that it kept. */
  const fetchCard = (cardId: string, fresh = false) => {
    const running = cardLoads.current.get(cardId)
    if (running && !fresh) return running
    const pending = (fresh ? client.loadCard(cardId, true) : client.loadCard(cardId)).finally(() => {
      if (cardLoads.current.get(cardId) === pending) cardLoads.current.delete(cardId)
    })
    cardLoads.current.set(cardId, pending)
    return pending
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
  const takeOut = (cards: TopicGroup['cards']) =>
    updateTaken(saved => ({ ...saved, ...Object.fromEntries(cards.map(card => [card.id, takenOutRecord(card)])) }))
  const putBack = (id: string) => updateTaken(({ [id]: _gone, ...others }) => others)

  /** The list on the page came from the board for this request, not from the server's memory. */
  const listIsFresh = useRef(false)
  const endRestoring = (done: string[]) => {
    for (const id of done) awaitingList.current.delete(id)
    setRestoring(ids => ids.filter(id => !done.includes(id)))
  }
  const applyQueue = (next: QueueAnswer, fresh = false) => {
    listIsFresh.current = fresh && !next.refreshing
    const remaining = reconcileSaved(pendingRef.current, next, fresh)
    if (remaining.length !== pendingRef.current.length) updatePending(() => remaining)
    const shown = [...awaitingList.current].filter(id => !next.cards.some(card => card.skipId === id))
    endRestoring(shown)
    setFinished(now => now?.later && shown.includes(now.later.skipId) ? null : now)
    const open = reviewRef.current.card
    const complete = completeList(next, fresh)
    if (complete) updateTaken(saved => stillTakenOut(saved, next))
    setQueue(next)
    const visible = withPending(withTakenOut(next, takenRef.current), currentHiddenIds())
    if (open) setFlow(items => refreshFlow(items, open, visible, complete))
  }

  const queueRead = useRef(0)
  const reloadQueue = async (onCount?: (count: number) => void) => {
    const read = ++queueRead.current
    let next: QueueAnswer
    try { next = await client.loadQueue(onCount, true) } catch (err) {
      if (read === queueRead.current) endRestoring([...awaitingList.current])
      throw err
    }
    if (read !== queueRead.current) return next
    setQueueError(null)
    applyQueue(next, true)
    return next
  }

  const refreshQueue = () => reloadQueue().catch(() => {
    setQueueError(LIST_NOT_REFRESHED)
    return null
  })

  // The only place that asks again by itself. While finished cards are read it looks each second. After
  // that it fetches the fresh list once, and while a card could not be read it looks every 30 seconds.
  const [lookAgain, setLookAgain] = useState(0)
  useEffect(() => {
    if (!queue) return
    const reading = Boolean(queue.topicsReading)
    if (!reading && !listIsFresh.current && (queue.refreshing || (queue.ageMs ?? 0) > 0)) {
      void refreshQueue().then(next => {
        if (next || queue.refreshing) return
        // Once is enough for the list. A card that could not be read is still asked for.
        listIsFresh.current = true
        setLookAgain(count => count + 1)
      })
      return
    }
    if (!reading && !queue.topicUnread?.length) return
    let current = true
    const look = () => {
      if (!reading && document.visibilityState !== 'visible') {
        document.addEventListener('visibilitychange', look, { once: true })
        return
      }
      const read = ++queueRead.current
      void (reading ? client.loadQueue() : client.loadQueue(undefined, true)).then(next => {
        if (!current || read !== queueRead.current) return
        setQueueError(null)
        applyQueue(next, !reading)
      }).catch(() => {
        if (!current) return
        setQueueError(LIST_NOT_REFRESHED)
        setLookAgain(count => count + 1)
      })
    }
    const timer = setTimeout(look, reading ? 1000 : RETRY_MS)
    return () => {
      current = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', look)
    }
  }, [client, queue, lookAgain])

  // The open list is still being read, so nothing in it was chosen yet. It grows with the topic.
  useEffect(() => {
    if (!topic || topic.runId || !topic.group.reading || !liveQueue) return
    const group = liveQueue.topics.find(item => item.name === topic.group.name)
    if (group && group !== topic.group) setTopic({ ...topic, group, snapshotId: liveQueue.snapshotId })
  }, [liveQueue, topic])

  const markHandled = (ids: string[]) => {
    for (const id of ids) forgetCard(id)
    // An answer that was asked for before this moment could still show these cards.
    queueRead.current += 1
    // A failed queue read must not put a completed operation back into the batch.
    setQueue(previous => {
      if (!previous) return null
      const cards = previous.cards.filter(card => !ids.includes(card.id))
      const topics = (previous.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => !ids.includes(card.id)),
      })).filter(group => group.cards.length || group.reading)
      return { ...previous, cards, topics, counts: {
        ...previous.counts, needs: needsInput(cards).length, recommended: recommended(cards).length,
      } }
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
    const read = ++queueRead.current
    void client.loadQueue(setReadingCount).then(next => {
      if (read !== queueRead.current) return
      applyQueue(next)
      setQueueError(null)
    }).catch((err: unknown) => {
      setQueueError(errorMessage(err, 'The review queue could not be read.'))
    })
  }, [client])

  const patchRun = (id: string, change: Partial<TopicRun>) =>
    setTopicRuns(runs => runs.map(run => run.id === id ? { ...run, ...change } : run))
  const showProgress = (id: string) => (progress: ApproveProgress) => {
    setTopicRuns(runs => runs.map(run => run.id === id && runActive(run)
      ? { ...run, progress: { ...progress, total: progress.total || run.progress.total, done: Math.max(progress.done, run.progress.done) } } : run))
  }

  const finishRun = async ({ id, topic: name, left = [] }: Pick<TopicRun, 'id' | 'topic' | 'left'>, receipts: CardReceipt[]) => {
    // An uncertain card is looked at again after a reload.
    if (receipts.every(item => item.result !== 'uncertain')) {
      forgetRun(client.sample, id)
      topicIntents.current.delete(name)
    }
    patchRun(id, { receipts })
    const accepted = receipts.filter(item => item.result === 'accepted').map(item => item.id)
    if (accepted.length) {
      takeOut(left)
      setTopicTicks(({ [name]: _done, ...others }) => others)
    }
    markHandled(accepted)
    await refreshQueue()
  }

  // Acceptances that were under way when the page was closed.
  useEffect(() => {
    if (!client.followOperation) return
    for (const stored of storedRuns(client.sample)) {
      const { id, cards } = stored
      if (runsUnderWay.current.has(id)) continue
      runsUnderWay.current.add(id)
      setTopicRuns(runs => [...runs.filter(run => run.id !== id),
        { ...stored, progress: { done: 0, total: cards.length, lost: false }, receipts: null, error: null }])
      void client.followOperation(id, showProgress(id)).then(async receipts => {
        if (receipts) return finishRun(stored, receipts)
        forgetRun(client.sample, id)
        setTopicRuns(runs => runs.filter(run => run.id !== id))
      }).catch((err: unknown) => patchRun(id, { error: errorMessage(err, 'The result is not known yet.') }))
        .finally(() => runsUnderWay.current.delete(id))
    }
  }, [client])

  const acceptTopic = (open: NonNullable<typeof topic>) => {
    const { group, snapshotId } = open
    const ticked = (card: TopicGroup['cards'][number]) => topicTicks[group.name]?.[card.id] !== false
    const chosen = group.cards.filter(ticked)
    if (!liveQueue || !chosen.length) return
    if (!(liveQueue.sample || (liveQueue.liveActionsEnabled && chosen.every(card => card.liveActionAllowed)))) return
    const items = chosen.map(card => ({
      resultVersion: card.resultVersion, textVersion: card.textVersion, commentMarks: card.commentMarks ?? [],
      id: card.id, packetVersion: card.packetVersion!, destination: card.destination,
      verdictAt: card.verdictAt ?? null, ownerQuestion: card.ownerQuestion ?? null,
    }))
    const kept = topicIntents.current.get(group.name) ?? { current: null }
    topicIntents.current.set(group.name, kept)
    const intent = intentFor(kept, [snapshotId, items], approvalIds)
    const id = intent.approveOperationId
    // A second tap comes before the page has drawn the first one.
    if (runsUnderWay.current.has(id)) return
    navigation.current++
    if (!startDecision(chosen.map(card => card.id))) return
    runsUnderWay.current.add(id)
    const run = { id, topic: group.name, cards: chosen, left: group.cards.filter(card => !ticked(card)) }
    storeRun(client.sample, run)
    setTopicRuns(runs => [...runs.filter(item => item.id !== id),
      { ...run, progress: { done: 0, total: items.length, lost: false }, receipts: null, error: null }])
    setTopic({ ...open, runId: id })
    void client.approve(items, snapshotId, intent, 'topic', showProgress(id)).then(receipts => finishRun(run, receipts)).catch(async (err: unknown) => {
      const listIsNew = err instanceof SelectionChanged
      const error = listIsNew ? 'The list is new. Please look again.' : errorMessage(err, 'The cards could not be accepted.')
      if (!(err instanceof UnknownOutcome)) forgetRun(client.sample, id)
      patchRun(id, { error })
      if (!listIsNew) return
      topicIntents.current.delete(group.name)
      const next = await refreshQueue()
      const fresh = next && !next.refreshing && withPending(withTakenOut(next, takenRef.current), currentHiddenIds()).topics.find(item => item.name === group.name)
      // Only a list that is still open gets the new cards.
      if (fresh) setTopic(now => now?.runId === id ? { ...now, group: fresh, snapshotId: next.snapshotId, view: next.snapshotId } : now)
    }).finally(() => runsUnderWay.current.delete(id))
  }

  const closeTopic = () => {
    // A result that was read is done. An acceptance under way moves to the home page.
    setTopicRuns(runs => runs.filter(run => run.id !== topic?.runId || runActive(run)))
    setTopic(null)
  }

  useEffect(() => {
    detailCache.current = new Map()
    cardLoads.current = new Map()
    prefetched.current = new Set()
    const stored = readPendingDecisions(client.sample)
    pendingRef.current = stored
    setPending(stored)
    for (const entry of stored) {
      if (entry.state === 'saving' || entry.failureKind === 'uncertain' || entry.failureKind === 'missing') {
        void sendApproval(entry, 'restore')
      }
    }
  }, [client])

  const preload = useRef(Promise.resolve())
  useEffect(() => {
    if (!liveQueue) return
    let cancelled = false
    const ahead = current
      ? flow.slice(pos + 1).filter(card => !hiddenIds.has(card.id)).slice(0, 3)
      : [...needsInput(liveQueue.cards), ...recommended(liveQueue.cards)].slice(0, 2)
    preload.current = preload.current.then(async () => {
      for (const card of ahead) {
        if (cancelled) return
        const version = card.id + selectionVersion(card)
        if (prefetched.current.has(version)) continue
        prefetched.current.add(version)
        if (card.poster) new Image().src = card.poster
        try {
          const answer = await fetchCard(card.id)
          rememberCard(answer.card)
        } catch {}
      }
    })
    return () => { cancelled = true }
  }, [client, liveQueue, current?.id, pos, flow, hiddenIds])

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
    if (saved.selectedVersions) {
      setSelection(Object.fromEntries(Object.entries(saved.selectedVersions).map(([id, version]) => {
        const card = liveQueue.cards.find(item => item.id === id)
        return [id, card && version === card.packetVersion ? selectionVersion(card) : version]
      })))
    }
    else if (saved.selectedIds.length) {
      setSelection(Object.fromEntries(liveQueue.cards.filter(item => saved.selectedIds.includes(item.id)).map(item => [item.id, selectionVersion(item)])))
    }
  }, [client, queue, liveQueue, hiddenIds])

  useEffect(() => {
    const save = () => {
      // A decision about this card is on its way. After loading again it must not open by itself.
      if (modalBusy) return clearReturnState()
      if (!queue || !current || !detail) return
      // While a link is open, the state from the moment of leaving is there already. Only the place is new.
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
    if (batch) {
      if (mark !== 'batch') history.pushState({ tinsnips: 'batch' }, '')
      return
    }
    if (topic) {
      if (mark !== 'topic') history.pushState({ tinsnips: 'topic' }, '')
      return
    }
    if (leavingHistory.current) {
      leavingHistory.current = false
      if (mark === 'sheet' || mark === 'batch' || mark === 'topic') return
    }
    if (mark === 'sheet' || mark === 'batch' || mark === 'topic') {
      history.replaceState(current ? { tinsnips: current.id } : {}, '')
    }
  }, [skipOpen, batch, topic, current?.id])

  useEffect(() => {
    const onBack = () => {
      const mark = (history.state as { tinsnips?: string } | null)?.tinsnips
      if (skipOpen && mark !== 'sheet') {
        setSkipOpen(false)
        return
      }
      if (batch && mark !== 'batch') {
        if (batchBusy) {
          history.pushState({ tinsnips: 'batch' }, '')
          return
        }
        setBatch(null)
        setReceipts(null)
        setBatchError(null)
        batchIntent.current = null
        return
      }
      if (topic && mark !== 'topic') {
        closeTopic()
        return
      }
      if (current && mark !== current.id) {
        closeDetail()
      }
    }
    window.addEventListener('popstate', onBack)
    return () => window.removeEventListener('popstate', onBack)
  }, [skipOpen, batch, topic, current, batchBusy])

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
    skipIntent.current = null
    refreshIntent.current = null
    setRefreshing(false)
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
      if (cancelled) return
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
          if (cancelled) return
          const restoreChanged = Boolean(saved?.cardId === cardId && saved.revision !== revision(again.card))
          const cachedChanged = Boolean(cached && revision(cached) !== revision(again.card))
          setChangedMeanwhile(restoreChanged || cachedChanged || again.differ)
          return
        }
      }
      const replaced = setDetail(card)
      setChangedMeanwhile(changed || replaced || versionsDiffer(queued, card))
    }).catch((err: unknown) => {
      if (cancelled) return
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

  // An open card that was taken out of a topic and changed is not that card any more.
  const openTakenOut = useRef<string | null>(null)
  useEffect(() => {
    const id = current?.id ?? null
    const busyOnCurrent = modalBusy || (id ? hiddenIds.has(id) : false)
    // Skipped elsewhere, or before the page was loaded again. The list shows it under the skipped cards.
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
    let nextPos = pos + 1
    while (nextPos < flow.length && hidden.has(flow[nextPos]!.id)) {
      nextPos++
    }
    if (nextPos >= flow.length) {
      if (fromApprove) behindListTap.changed()
      setSkipOpen(false)
      setFlow([])
      setPos(0)
      setDetail(null)
      clearReturnState()
      dropCardHistory()
      if (fromApprove) setFinished({ navigation: navigation.current })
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

  const sendApproval = async (decision: PendingDecision, mode: 'send' | 'restore' | 'check') => {
    const opId = decision.intent.approveOperationId
    if (inFlightApprovals.current.has(opId)) return
    inFlightApprovals.current.add(opId)
    const onProgress = (progress: ApproveProgress) => {
      updatePending(list => list.map(entry =>
        entry.intent.approveOperationId === opId && entry.state === 'saving'
          ? { ...entry, lost: progress.lost }
          : entry,
      ))
    }
    try {
      let nextReceipts: CardReceipt[] | null = null
      if (mode !== 'send') {
        if (!client.followOperation) throw new UnknownOutcome('The result is not known yet.')
        nextReceipts = await client.followOperation(opId, onProgress)
        if (!nextReceipts && mode === 'restore') {
          replacePending(opId, { ...decision, state: 'failed', failureKind: 'missing', error: 'Not saved yet.' })
          return
        }
      }
      if (!nextReceipts) {
        nextReceipts = await client.approve(
          [decision.item],
          decision.snapshotId,
          decision.intent,
          decision.purpose,
          onProgress,
        )
      }
      const item = nextReceipts.find(receipt => receipt.id === decision.cardId)
      if (item?.result === 'accepted') {
        if (takenRef.current[item.id]) putBack(item.id)
        markHandled([item.id])
        replacePending(opId, { ...decision, state: 'saved' })
        const text = (item.receipt && /Jira/.test(item.receipt)
          ? item.receipt
          : `${item.id} moved to ${item.destination ?? decision.destination} in Jira. If this was a mistake, move it back to Ready for Review in Jira.`
        ).replace(/\.{2,}/g, '.')
        setSavedReceipts(prev => [...prev, { id: item.id, text }])
        if (!reviewRef.current.card && !reviewRef.current.finished) addMessage(text)
        void refreshQueue()
        return
      }
      const changed = item?.result === 'skipped'
      const uncertain = !item || item.result === 'uncertain'
      const reason = item?.reason ?? `Approval result: ${item?.result ?? 'uncertain'}.`
      if (!uncertain) forgetCard(decision.cardId)
      replacePending(opId, {
        ...decision,
        state: 'failed',
        lost: false,
        error: reason,
        failureKind: changed ? 'changed' : uncertain ? 'uncertain' : 'retryable',
      })
      void refreshQueue()
    } catch (err: unknown) {
      if (err instanceof SelectionChanged) {
        forgetCard(decision.cardId)
        replacePending(opId, {
          ...decision,
          state: 'failed',
          lost: false,
          error: 'This card changed. Take a fresh look before you decide.',
          failureKind: 'changed',
        })
        void refreshQueue()
        return
      }
      const msg = errorMessage(err, 'Approval was refused.')
      const unknown = err instanceof UnknownOutcome
      replacePending(opId, {
        ...decision,
        state: 'failed',
        lost: false,
        error: msg,
        failureKind: unknown ? 'uncertain' : 'retryable',
      })
      if (!unknown) void refreshQueue()
    } finally {
      inFlightApprovals.current.delete(opId)
    }
  }

  const runApprove = () => {
    if (!liveQueue || !detail || !current || !detailReady || detail.id !== current.id) return
    if (!actionsEnabled || detail.stale || detail.hold) return
    if (!detail.destination) {
      setCardError(detail.finding.questionIncomplete ? QUESTION_INCOMPLETE : 'No destination is recorded.')
      return
    }
    if (!guardSend()) return
    const frozen: PendingDecision = {
      cardId: detail.id,
      cardTitle: savedLine ?? detail.preparedTitle ?? detail.title,
      destination: detail.destination,
      sample: liveQueue.sample,
      snapshotId: liveQueue.snapshotId,
      purpose: fromTopic ? 'topic' : 'single',
      item: { ...approvalItem(detail), reviewCycleId: detail.reviewCycleId },
      intent: approvalIds(),
      state: 'saving',
    }
    approveTap.changed()
    if (!startDecision([detail.id], frozen)) return
    void sendApproval(frozen, 'send')
    advance(true)
  }

  const retryPending = (entry: PendingDecision) => {
    if (!pendingRef.current.includes(entry) || inFlightApprovals.current.has(entry.intent.approveOperationId)) return
    navigation.current++
    const next: PendingDecision = {
      ...entry,
      intent: entry.failureKind === 'retryable' ? approvalIds() : entry.intent,
      state: 'saving',
      error: undefined,
      failureKind: undefined,
      lost: false,
    }
    replacePending(entry.intent.approveOperationId, next)
    void sendApproval(next, entry.failureKind === 'uncertain' ? 'check' : 'send')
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
    const request = reloadQueue()
    const read = queueRead.current
    void request.then(next => {
      if (navigation.current !== opened || queueRead.current !== read || !pendingRef.current.includes(entry)) return
      const { cardId, cardTitle, intent } = entry
      const topic = topicCard(next, cardId)
      if (topic && !next.refreshing) takeOut([topic])
      const hydrated = withPending(withTakenOut(next, takenRef.current), currentHiddenIds())
      const items = reviewFlow(hydrated, cardId)
      const index = items.findIndex(card => card.id === cardId)
      if (next.refreshing || index < 0) {
        const gone = completeList(next, true) && !topic && !next.cards.some(card => card.id === cardId)
        if (gone) replacePending(intent.approveOperationId, null)
        const message = gone ? `${cardTitle} is no longer in the review queue.` : `Could not open ${cardTitle}. Please look again.`
        report(message)
        return
      }
      forgetCard(cardId)
      replacePending(intent.approveOperationId, null)
      openFlow(items, index)
      if (reviewRef.current.card?.id === cardId) {
        void reloadCard(cardId).catch((err: unknown) => {
          if (reviewRef.current.card?.id === cardId) setCardError(errorMessage(err, 'Could not load this card.'))
        })
      }
    }).catch((err: unknown) => {
      if (navigation.current === opened) report(`Could not open ${entry.cardTitle}. ${errorMessage(err, 'Could not refresh the list.')}`)
    })
  }

  const runSkip = async (path: 'later' | 'more_evidence' | 'request_changes', note: string | null) => {
    if (!actionsEnabled || modalBusy || !detail || detail.stale || !current) return
    if (!guardSend()) return
    navigation.current++
    const sendBack = path === 'more_evidence' || path === 'request_changes'
    const reason = path === 'more_evidence' && note ? `Proof missing: ${note}` : note
    const writePath = sendBack ? 'request_changes' : path
    const operationId = intentFor(skipIntent, [detail.id, detail.reviewCycleId, revision(detail), writePath, reason], newOperationId)
    if (!startDecision([detail.id])) return
    const onCard = () => reviewRef.current.card?.id === detail.id
    const report = (message: string) => {
      if (onCard() && reviewRef.current.skipOpen) setSkipError(message)
      else {
        const text = `${savedLine ?? detail.preparedTitle ?? detail.title}: ${message}`
        addMessage(text, true)
        setFinished(now => now && { ...now, navigation: undefined })
      }
    }
    setSkipping(ids => [...ids, detail.id])
    setSkipError(null)
    try {
      const receipt = await client.skip({
        cardId: detail.id,
        reviewCycleId: detail.reviewCycleId,
        textVersion: detail.textVersion,
        resultVersion: detail.resultVersion,
        verdictAt: detail.verdictAt,
        commentMarks: detail.commentMarks,
        packetVersion: detail.packetVersion,
        path: writePath,
        note: reason,
        operationId,
      }, progress => {
        if (onCard() && reviewRef.current.skipOpen) setSkipError(progress.lost ? progressSentence(progress) : null)
      })
      if (receipt.result === 'failed' || receipt.result === 'uncertain') {
        if (receipt.result === 'failed') {
          if (onCard()) skipIntent.current = null
          void refreshQueue()
        }
        report(receipt.reason ?? (receipt.result === 'uncertain' ? 'The result is not known yet.' : 'Skip was refused.'))
        return
      }
      if (onCard()) skipIntent.current = null
      putBack(detail.id)
      markHandled([detail.id])
      const savedReason = (receipt.reason ?? reason)?.trim().replace(/\.+$/, '').replace(/\.{2,}/g, '.')
      const text = sendBack
        ? `${detail.id} moved to Queued in Jira with your reason${savedReason ? `: ${savedReason}` : ''}. If this was a mistake, move it back to Ready for Review in Jira.`
        : `${detail.id} stays in Ready for Review. Show it again to put it back on your list.`
      if (!onCard() || advance()) addMessage(text)
      else setFinished({ text, later: path === 'later' ? { cardId: detail.id, skipId: operationId } : undefined })
      void refreshQueue()
    } catch (err: unknown) {
      void refreshQueue()
      report(errorMessage(err, 'Skip was refused.'))
    } finally {
      setSkipping(ids => ids.filter(id => id !== detail.id))
    }
  }

  if (queueError && !liveQueue) {
    return (
      <main>
        {client.sample && <TestRecordsBand />}
        <p className="empty">{queueError}</p>
        <button className="btn" type="button" onClick={() => {
          setQueueError(null)
          void reloadQueue(setReadingCount).catch((err: unknown) => setQueueError(errorMessage(err, 'The review queue could not be read.')))
        }}>Try again</button>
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

  const restoreSkip = (cardId: string, skipId: string) => {
    navigation.current++
    setRestoring(ids => [...ids, skipId])
    void client.restoreSkip(cardId, skipId).then(async () => {
      awaitingList.current.add(skipId)
      await refreshQueue()
    }).catch(async (err: unknown) => {
      endRestoring([skipId])
      await refreshQueue()
      setQueueError(errorMessage(err, 'The card could not be shown again.'))
    })
  }
  const selected = recommended(liveQueue.cards).filter(card =>
    (!selection || selection[card.id] === selectionVersion(card)) &&
    (detail?.id !== card.id || (detail.batchEligible && !detail.hold && !versionsDiffer(card, detail))))
  const versions = (cards: QueueCard[]) => Object.fromEntries(cards.map(card => [card.id, selectionVersion(card)]))
  const remaining = selected.filter(card =>
    flow.some(item => item.id === card.id && selectionVersion(item) === selectionVersion(card)))
  const messageList = messages.length && !skipOpen && !batch && !topic ? (
    <div className={finished ? 'empty' : 'toast'}>
      {messages.map(line => <MessageLine key={line.id} line={line} dismiss={dismiss} />)}
    </div>
  ) : null
  const detailPendingBanner = (savingDecisions(pending).length > 0 || failedDecisions(pending).length > 0) ? (
    <div className="pending-strip">
      <div className="wrap">
        <PendingStatus persisted={persisted} pending={pending} onTryAgain={retryPending} onLookAgain={lookAgainPending} />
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
            {finished.later && !liveQueue.cards.some(card => card.skipId === finished.later?.skipId) ? (
              <button className="btn" type="button" disabled={restoring.includes(finished.later.skipId)} onClick={() => {
                const { cardId, skipId } = finished.later!
                restoreSkip(cardId, skipId)
              }}>{restoring.includes(finished.later.skipId) ? 'One moment' : 'Show it again'}</button>
            ) : null}
            <button className="btn" type="button" onClick={() => { navigation.current++; setFinished(null); setSavedReceipts([]) }}>Back to queue</button>
          </main>
        )
      })() : null}
      {!current && messageList}
      {queueError && <p role="alert">{queueError} <button onClick={() => void refreshQueue()}>Try again</button></p>}
      <QueueView
        answer={liveQueue}
        pendingBanner={!current && !finished ? <PendingStatus persisted={persisted} pending={pending} onTryAgain={retryPending} onLookAgain={lookAgainPending} className="pending-status pending-queue" /> : null}
        hasPending={pending.some(entry => entry.state !== 'saved')}
        onRestore={(cardId, skipId) => { if (behindListTap.counts()) restoreSkip(cardId, skipId) }}
        restoring={restoring}
        selectedCount={selected.length}
        onResetSelection={() => setSelection(null)}
        filter={filter}
        searchOpen={searchOpen}
        search={search}
        onFilter={setFilter}
        onToggleSearch={() => {
          setSearchOpen((open) => {
            if (open) setSearch('')
            return !open
          })
        }}
        onSearch={setSearch}
        onReview={() => { if (behindListTap.counts()) openFlow(needsInput(liveQueue.cards)) }}
        onApproveBatch={() => {
          if (!behindListTap.counts()) return
          setReceipts(null)
          setBatchError(null)
          batchIntent.current = null
          navigation.current++
          setBatch({ cards: selected, snapshotId: liveQueue.snapshotId })
        }}
        topicRuns={topicRuns.filter(run => run.id !== topic?.runId)}
        onCloseRun={id => setTopicRuns(runs => runs.filter(run => run.id !== id))}
        onLookTopic={(group) => {
          if (!behindListTap.counts()) return
          navigation.current++
          setTopic({ group, snapshotId: liveQueue.snapshotId, view: liveQueue.snapshotId,
            runId: topicRuns.find(run => run.topic === group.name && runActive(run))?.id })
        }}
        onOpenCard={(card) => {
          if (!behindListTap.counts()) return
          const items = reviewFlow(liveQueue, card.id)
          openFlow(items, items.findIndex(item => item.id === card.id))
        }}
      />
      {current && !detailReady ? (
        <dialog className="reading" ref={node => { if (node && !node.open) node.showModal() }}
          aria-label={cardError ? savedLine ?? current.preparedTitle ?? current.title : 'Loading card'} onCancel={() => {
            closeDetail()
            dropCardHistory()
          }}>
          <nav>
            {liveQueue.sample && <TestRecordsBand />}
            <div className="wrap">
              <button type="button" onClick={() => {
                closeDetail()
                dropCardHistory()
              }}>
                Back
              </button>
              {flow.length > 1 ? <span className="progress">
                {pos + 1} of {flow.length}
              </span> : null}
            </div>
          </nav>
          {detailPendingBanner}
          {messageList}
          <section className="wrap body">
            <h2>{savedLine ?? current.preparedTitle ?? current.title}</h2>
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
            {current.destination && <div className="transit">Approval moves this card to <b>{current.destination}</b></div>}
            <button type="button" className="btn" onClick={() => advance(false)}>
              {pos + 1 < flow.length ? 'Next card' : 'Back to queue'}
            </button>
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
          actionsEnabled={actionsEnabled}
          actionsNotice={skipBusy ? 'Saving…' : rereadNotice ?? (liveQueue.liveActionsNotice === LIVE_ACTIONS_OFF_MESSAGE ? null : liveQueue.liveActionsNotice)}
          position={pos + 1}
          total={flow.length}
          changedMeanwhile={changedMeanwhile && !hiddenIds.has(detail.id)}
          stagedApproval={stagedApproval}
          restore={restore}
          place={reopenAt.current?.cardId === detail.id && reopenAt.current.revision === revision(detail) ? reopenAt.current : null}
          busy={modalBusy}
          actionError={cardError}
          receiptMessage={messageList}
          refreshing={refreshing}
          pendingBanner={detailPendingBanner}
          onClose={() => {
            closeDetail()
            dropCardHistory()
          }}
          onSkip={() => { if (actionsEnabled && !modalBusy) { navigation.current++; setSkipOpen(true) } }}
          onStageApproval={() => { navigation.current++; setStagedApproval(true) }}
          onApprove={() => {
            if (approveTap.counts()) runApprove()
          }}
          onRefreshEvidence={() => {
            if (!detailReady || !detail) return
            const operationId = intentFor(refreshIntent, [detail.id, detail.packetVersion], newOperationId)
            navigation.current++
            setRefreshing(true)
            setCardError(null)
            void client.refreshEvidence(detail.id, operationId).then((answer) => {
              if (reviewRef.current.card?.id !== detail.id) return
              refreshIntent.current = null
              const card = answer.card
              if (setDetail(card)) setChangedMeanwhile(true)
              if (card.reviewRun.state !== 'running') void refreshQueue()
            }).catch((err: unknown) => {
              if (reviewRef.current.card?.id !== detail.id) return
              if (cardMissing(err)) {
                forgetCard(detail.id)
                setDetail(null)
              }
              setCardError(errorMessage(err, 'Could not refresh evidence.'))
            }).finally(() => {
              if (reviewRef.current.card?.id === detail.id) setRefreshing(false)
            })
          }}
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
              selectedIds: selected.map(card => card.id),
              selectedVersions: versions(selected),
              flowIds: flow.map(card => card.id),
              revision: revision(detail),
            })
          }}
          onRestoreUsed={onRestoreUsed}
          remainingApprovals={remaining.length === 1 && remaining[0]?.id === current?.id ? 0 : remaining.length}
          onApproveRest={() => {
            setReceipts(null)
            setBatchError(null)
            batchIntent.current = null
            navigation.current++
            setBatch({ cards: remaining, snapshotId: liveQueue.snapshotId })
          }}
        />
      ) : null}
      {skipOpen && detailReady && detail ? (
        <SkipSheet
          key={`skip-${detail.id}`}
          cardId={detail.id}
          busy={modalBusy}
          error={skipError}
          onCancel={() => {
            setSkipOpen(false)
            leaveOverlay()
          }}
          onLater={() => {
            void runSkip('later', null)
          }}
          onNote={(path, note) => {
            void runSkip(path, note)
          }}
        />
      ) : null}
      {batch ? (
        <BatchDialog
          cards={batch.cards}
          receipts={receipts}
          actionsEnabled={Boolean(liveQueue.sample || (liveQueue.liveActionsEnabled && batch.cards.every(card => card.liveActionAllowed)))}
          liveActionsNotice={liveQueue.liveActionsNotice}
          busy={batchBusy}
          error={batchError}
          onRemove={(id) => {
            const kept = batch.cards.filter(card => card.id !== id)
            setSelection(versions(kept))
            setBatch({ ...batch, cards: kept })
          }}
          onCancel={() => {
            if (batchBusy) return
            setBatch(null)
            leaveOverlay()
            setReceipts(null)
            setBatchError(null)
            batchIntent.current = null
          }}
          onConfirm={() => {
            if (!batch.cards.length) return
            if (!(liveQueue.sample || (liveQueue.liveActionsEnabled && batch.cards.every(card => card.liveActionAllowed !== false)))) return
            if (batch.cards.some((card) => !card.packetVersion)) {
              setBatchError('A selected card is missing its version.')
              return
            }
            const items = batch.cards.map(approvalItem)
            const intent = intentFor(batchIntent, [batch.snapshotId, items], approvalIds)
            navigation.current++
            if (!startDecision(items.map(card => card.id))) return
            setBatchBusy(true)
            setBatchError(null)
            void client.approve(
              items, batch.snapshotId, intent, 'batch',
              progress => setBatchError(progress.lost ? progressSentence(progress) : null),
            ).then(async (nextReceipts) => {
              const accepted = nextReceipts.filter(item => item.result === 'accepted').map(item => item.id)
              markHandled(accepted)
              setSelection(versions(selected.filter(card => !accepted.includes(card.id))))
              setReceipts(nextReceipts)
              closeDetail()
              await refreshQueue()
            }).catch(async (err: unknown) => {
              if (err instanceof SelectionChanged) {
                batchIntent.current = null
                setBatch(null)
                addMessage('The selection changed. Review the cards again.')
                if (current) {
                  setChangedMeanwhile(true)
                  await reloadBoth(current.id).catch(() => setQueueError('Could not refresh the queue.'))
                } else await refreshQueue()
                return
              }
              setBatchError(errorMessage(err, 'Batch approval was refused.'))
            }).finally(() => {
              setBatchBusy(false)
            })
          }}
          onCloseReceipts={() => {
            setBatch(null)
            setReceipts(null)
            setBatchError(null)
            batchIntent.current = null
          }}
        />
      ) : null}
      {topic ? (() => {
        const run = topicRuns.find(item => item.id === topic.runId)
        // During an acceptance the list shows exactly the cards that were sent.
        const sent = run && runActive(run) ? run.cards : null
        const group = sent ? { ...topic.group, cards: sent } : topic.group
        const ticks = sent ? {} : topicTicks[group.name] ?? {}
        const now = liveQueue.topics.find(item => item.name === group.name)
        return (
          <TopicDialog
            key={topic.view}
            topic={group}
            ticked={ticks}
            receipts={run?.receipts ?? null}
            progress={run && runActive(run) ? run.progress : null}
            actionsEnabled={liveQueue.sample || liveQueue.liveActionsEnabled}
            blocked={liveQueue.sample ? [] : group.cards.filter(card => ticks[card.id] !== false && !card.liveActionAllowed).map(card => card.id)}
            reading={now ? now.reading : group.reading}
            liveActionsNotice={liveQueue.liveActionsNotice}
            error={run?.error ?? null}
            onToggle={(id) => setTopicTicks(previous => ({ ...previous,
              [group.name]: { ...previous[group.name], [id]: previous[group.name]?.[id] === false } }))}
            onCancel={() => {
              closeTopic()
              leaveOverlay()
            }}
            onConfirm={() => acceptTopic(topic)}
            onTakeOut={() => {
              takeOut(group.cards.filter(card => ticks[card.id] === false))
              setTopicTicks(({ [group.name]: _done, ...others }) => others)
              const cards = group.cards.filter(card => ticks[card.id] !== false)
              if (cards.length) return setTopic({ ...topic, group: { ...group, cards } })
              behindListTap.changed()
              closeTopic()
              leaveOverlay()
            }}
            onCloseReceipts={closeTopic}
          />
        )
      })() : null}
    </>
  )
}
