import { useCallback, useEffect, useRef, useState } from 'react'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { LIVE_ACTIONS_OFF_MESSAGE } from '../../shared/tinsnipsApi'
import { BatchDialog } from './BatchDialog'
import { TopicDialog } from './TopicDialog'
import { SelectionChanged, type ApproveIntent, type TinSnipsClient } from './client'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { errorMessage, newOperationId } from './operationId'
import { ContextAnchor } from './links'
import { QueueView } from './QueueView'
import { needsInput, recommended } from './queue'
import { clearReturnState, loadReturnState, saveReturnState } from './returnState'
import { TestRecordsBand } from './TestRecordsBand'
import { SkipSheet } from './SkipSheet'
import type { CardDetail, CardReceipt, QueueAnswer, QueueCard, QueueFilter, TopicGroup } from './types'

const TOPIC_OP = 'tinsnips.topicOperation'
const TAKEN_OUT = 'tinsnips.takenOut'
import './tinsnips.css'

type TakenOut = Record<string, { textVersion: string; line: string; destination: 'Done' | 'Waiting for Prod Release'; title: string }>

function readTakenOut(): TakenOut {
  try { return JSON.parse(localStorage.getItem(TAKEN_OUT) ?? '{}') as TakenOut } catch { return {} }
}

function writeTakenOut(value: TakenOut) {
  localStorage.setItem(TAKEN_OUT, JSON.stringify(value))
}

function applyTakenOut(answer: QueueAnswer): QueueAnswer {
  const taken = readTakenOut()
  const next = { ...taken }
  const takenOut: QueueCard[] = []
  const topics = (answer.topics ?? []).map(group => ({
    ...group,
    cards: group.cards.filter(card => {
      const saved = taken[card.id]
      if (!saved) return true
      if (saved.textVersion !== (card.textVersion ?? '')) {
        delete next[card.id]
        return true
      }
      const row = answer.cards.find(item => item.id === card.id)
      takenOut.push({
        id: card.id, area: row?.area ?? '', title: card.title, group: 'needs_input',
        cardUrl: card.cardUrl, readReason: null, held: false, evidenceRequested: false,
        destination: card.destination, batchEligible: false, poster: row?.poster ?? null,
        textVersion: card.textVersion, resultVersion: card.resultVersion, verdictAt: card.verdictAt ?? null,
        ownerQuestion: card.ownerQuestion ?? null, packetVersion: card.packetVersion,
        liveActionAllowed: card.liveActionAllowed, commentMarks: card.commentMarks, topic: null,
      })
      return false
    }),
  })).filter(group => group.cards.length)
  for (const id of Object.keys(next)) {
    if (!(answer.topics ?? []).some(group => group.cards.some(card => card.id === id))
      && !answer.cards.some(card => card.id === id && card.topic)) delete next[id]
  }
  writeTakenOut(next)
  const takenIds = new Set(takenOut.map(card => card.id))
  const cards = answer.cards.map(card => takenIds.has(card.id)
    ? { ...card, topic: null, group: 'needs_input' as const, destination: takenOut.find(item => item.id === card.id)?.destination ?? card.destination }
    : card)
  return { ...answer, topics, cards, takenOut }
}

function overlayTakenOut(card: CardDetail, taken: TakenOut[string] | undefined): CardDetail {
  if (!taken || taken.textVersion !== (card.textVersion ?? '')) return card
  return {
    ...card, gathering: false, stale: false, destination: taken.destination, batchEligible: false,
    ownerNote: { askedFor: card.askedFor === 'Not recorded' ? taken.line : card.askedFor, got: taken.line, notPerfect: null, question: '', more: '' },
    approvalText: null, approvalBlocker: null,
  }
}

function intentFor<T>(ref: { current: { key: string; value: T } | null }, input: unknown, create: () => T) {
  const key = JSON.stringify(input)
  if (ref.current?.key !== key) ref.current = { key, value: create() }
  return ref.current.value
}

function approvalIds(): ApproveIntent {
  return { selectionOperationId: newOperationId(), approveOperationId: newOperationId() }
}

const selectionVersion = (card: QueueCard | CardDetail) => JSON.stringify([card.packetVersion, card.textVersion, card.resultVersion, card.commentMarks ?? [], card.verdictAt, card.ownerQuestion])
const approvalItem = (card: QueueCard | CardDetail) => ({
  resultVersion: card.resultVersion, textVersion: card.textVersion, commentMarks: card.commentMarks ?? [],
  id: card.id, packetVersion: card.packetVersion!, destination: card.destination,
  verdictAt: card.verdictAt ?? null, ownerQuestion: card.ownerQuestion ?? null,
})
const revision = (card: CardDetail) => card.revision ?? card.packetVersion

function versionsDiffer(queueCard: QueueCard | null, detail: CardDetail | null): boolean {
  if (!queueCard?.packetVersion || !detail) return false
  return selectionVersion(detail) !== selectionVersion(queueCard)
}

export function TinSnipsApp({ client }: { client: TinSnipsClient }) {
  const [queue, setQueue] = useState<QueueAnswer | null>(null)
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
  const [detail, setDetail] = useState<CardDetail | null>(null)
  const [skipOpen, setSkipOpen] = useState(false)
  const [batch, setBatch] = useState<{ cards: QueueCard[]; snapshotId: string } | null>(null)
  const [topic, setTopic] = useState<TopicGroup | null>(null)
  const [topicTicks, setTopicTicks] = useState<Record<string, Record<string, boolean>>>({})
  const [topicReceipts, setTopicReceipts] = useState<CardReceipt[] | null>(null)
  const [topicProgress, setTopicProgress] = useState<string | null>(null)
  const [topicError, setTopicError] = useState<string | null>(null)
  const [selection, setSelection] = useState<Record<string, string | null> | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [receipts, setReceipts] = useState<CardReceipt[] | null>(null)
  const [stagedApproval, setStagedApproval] = useState(false)
  const [restore, setRestore] = useState<PlaybackSnapshot | null>(null)
  const [changedMeanwhile, setChangedMeanwhile] = useState(false)
  const [busy, setBusy] = useState(false)
  const [finished, setFinished] = useState<{ text: string; later?: { cardId: string; skipId: string } } | null>(null)
  const current = flow[pos] ?? null
  const currentRef = useRef(current)
  currentRef.current = current
  const leavingHistory = useRef(false)
  const liveQueue = queue
  const cardActions = (card: QueueCard | CardDetail | null) => {
    if (!liveQueue) return false
    if (liveQueue.sample) return true
    if (!liveQueue.liveActionsEnabled) return false
    if (!card) return false
    const queued = liveQueue.cards.find(item => item.id === card.id)
    return queued?.liveActionAllowed !== false
  }
  const actionsEnabled = current?.group !== 'skipped' && cardActions(current)
  const detailReady = Boolean(detail && current && detail.id === current.id)
  const approveIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const skipIntent = useRef<{ key: string; value: string } | null>(null)
  const refreshIntent = useRef<{ key: string; value: string } | null>(null)
  const batchIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const topicIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const versionReloadFor = useRef<string | null>(null)
  const restored = useRef(false)
  const returning = useRef<ReturnType<typeof loadReturnState>>(null)
  const onRestoreUsed = useCallback(() => setRestore(null), [])
  const detailCache = useRef(new Map<string, CardDetail>())
  const prefetched = useRef(false)

  const applyQueue = (next: QueueAnswer) => {
    const shown = applyTakenOut(next)
    setQueue(previous => {
      const topics = shown.topicsReading && previous?.topics?.length && !(shown.topics ?? []).length
        ? previous.topics
        : shown.topics
      return { ...shown, topics }
    })
    setFlow(items => items.map(item => shown.cards.find(card => card.id === item.id) ?? shown.takenOut?.find(card => card.id === item.id) ?? item))
  }

  const queueRead = useRef(0)
  const followTopicReads = async (read: number) => {
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 400))
      if (read !== queueRead.current) return
      const next = await client.loadQueue()
      if (read !== queueRead.current) return
      applyQueue(next)
      if (!next.topicsReading) return next
    }
  }
  const reloadQueue = async () => {
    const read = ++queueRead.current
    const next = await client.loadQueue(undefined, true)
    if (read !== queueRead.current) return next
    setQueueError(null)
    applyQueue(next)
    if (next.topicsReading) {
      void followTopicReads(read).catch((err: unknown) => {
        if (read === queueRead.current) setQueueError(errorMessage(err, 'The finished cards could not be read.'))
      })
    }
    return next
  }

  const refreshQueue = () => reloadQueue().catch((err: unknown) => {
    setQueueError(errorMessage(err, 'Could not refresh the queue.'))
    return null
  })

  const markHandled = (ids: string[]) => {
    for (const id of ids) detailCache.current.delete(id)
    // A failed queue read must not put a completed operation back into the batch.
    setQueue(previous => {
      if (!previous) return null
      const cards = previous.cards.filter(card => !ids.includes(card.id))
      const topics = (previous.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => !ids.includes(card.id)),
      })).filter(group => group.cards.length)
      const takenOut = (previous.takenOut ?? []).filter(card => !ids.includes(card.id))
      return { ...previous, cards, topics, takenOut, counts: {
        ...previous.counts, needs: needsInput(cards).length, recommended: recommended(cards).length,
      } }
    })
  }

  const rememberCard = (card: CardDetail) => {
    detailCache.current.set(card.id, card)
  }

  const shownCard = (card: CardDetail) => overlayTakenOut(card, readTakenOut()[card.id])

  const reloadCard = async (cardId: string) => {
    const answer = await client.loadCard(cardId)
    const card = shownCard(answer.card)
    rememberCard(card)
    if (currentRef.current?.id === cardId) setDetail(card)
    return card
  }

  const reloadBoth = async (cardId: string) => {
    const next = await reloadQueue()
    const card = await reloadCard(cardId)
    const fresh = next.cards.find((item) => item.id === cardId) ?? null
    if (versionsDiffer(fresh, card)) setChangedMeanwhile(true)
  }

  useEffect(() => {
    if (initialRead.current === client) return
    initialRead.current = client
    const read = ++queueRead.current
    void client.loadQueue(setReadingCount).then(next => {
      if (read !== queueRead.current) return
      applyQueue(next)
      setQueueError(null)
      const savedOp = sessionStorage.getItem(TOPIC_OP)
      if (savedOp && client.readOperation) {
        void client.readOperation(savedOp).then(async receipts => {
          if (!receipts) return
          const done = receipts.every(item => item.result !== 'uncertain')
          if (!done) {
            setTopicProgress(`${receipts.filter(item => item.result !== 'uncertain').length} of ${receipts.length} done`)
            return
          }
          sessionStorage.removeItem(TOPIC_OP)
          setTopicReceipts(receipts)
          await refreshQueue()
        }).catch(() => {})
      }
      if (next.topicsReading) {
        void followTopicReads(read).catch((err: unknown) => {
          if (read === queueRead.current) setQueueError(errorMessage(err, 'The finished cards could not be read.'))
        })
      } else if (next.refreshing || (next.ageMs ?? 0) > 0) {
        void client.loadQueue(undefined, true).then(fresh => {
          if (read === queueRead.current) applyQueue(fresh)
        }).catch(() => {})
      }
    }).catch((err: unknown) => {
      setQueueError(errorMessage(err, 'The review queue could not be read.'))
    })
  }, [client])

  useEffect(() => {
    detailCache.current = new Map()
    prefetched.current = false
  }, [client])

  useEffect(() => {
    if (!queue || prefetched.current) return
    const ready = [...needsInput(queue.cards), ...recommended(queue.cards)]
      .filter((card, index, all) => all.findIndex(item => item.id === card.id) === index)
      .slice(0, 5)
    if (ready.length === 0) return
    prefetched.current = true
    for (const card of ready) {
      void client.loadCard(card.id).then((answer) => {
        rememberCard(shownCard(answer.card))
      }).catch(() => {})
    }
  }, [client, queue])

  useEffect(() => {
    if (!queue || restored.current) return
    restored.current = true
    const saved = loadReturnState()
    if (!saved || (saved.sample !== undefined && saved.sample !== queue.sample)) return
    clearReturnState()
    const card = queue.cards.find(item => item.id === saved.cardId && item.group !== 'skipped')
    if (!card) {
      setQueueError('The card you were reviewing is no longer in the queue.')
      return
    }
    const items = saved.flowIds
      ? saved.flowIds.flatMap(id => queue.cards.filter(item => item.id === id && item.group !== 'skipped'))
      : queue.cards.filter(item => item.group === card.group)
    setFlow(items)
    setPos(Math.max(0, items.findIndex(item => item.id === card.id)))
    returning.current = saved
    if (saved.selectedVersions) {
      setSelection(Object.fromEntries(Object.entries(saved.selectedVersions).map(([id, version]) => {
        const card = queue.cards.find(item => item.id === id)
        return [id, card && version === card.packetVersion ? selectionVersion(card) : version]
      })))
    }
    else if (saved.selectedIds.length) {
      setSelection(Object.fromEntries(queue.cards.filter(item => saved.selectedIds.includes(item.id)).map(item => [item.id, selectionVersion(item)])))
    }
  }, [client, queue])

  useEffect(() => {
    const save = () => {
      if (!queue || !current || !detail) return
      saveReturnState({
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
  }, [queue, current, detail, flow, restore])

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
        if (busy) {
          history.pushState({ tinsnips: 'sheet' }, '')
          return
        }
        setSkipOpen(false)
        return
      }
      if (batch && mark !== 'batch') {
        if (busy) {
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
        if (busy) {
          history.pushState({ tinsnips: 'topic' }, '')
          return
        }
        setTopic(null)
        setTopicReceipts(null)
        setTopicError(null)
        setTopicProgress(null)
        topicIntent.current = null
        return
      }
      if (current && mark !== current.id) closeDetail()
    }
    window.addEventListener('popstate', onBack)
    return () => window.removeEventListener('popstate', onBack)
  }, [skipOpen, batch, topic, current, busy])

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
    if (!message || finished) return
    const timer = setTimeout(() => setMessage(null), 4500)
    return () => clearTimeout(timer)
  }, [message, finished])

  useEffect(() => {
    if (!detail || detail.id !== current?.id || detail.reviewRun.state !== 'running') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      try {
        const answer = await client.loadCard(detail.id)
        if (cancelled) return
        const card = shownCard(answer.card)
        if (detail.packetVersion !== card.packetVersion) setChangedMeanwhile(true)
        setDetail(card)
        if (card.reviewRun.state !== 'running') {
          await refreshQueue()
          return
        }
      } catch (err) {
        if (!cancelled) setCardError(errorMessage(err, 'Could not read the evidence run.'))
      }
      if (!cancelled) timer = setTimeout(check, 3000)
    }
    timer = setTimeout(check, 3000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [client, current?.id, detail?.id, detail?.reviewRun.state, detail?.packetVersion])

  useEffect(() => {
    if (!current || busy) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      void client.loadCard(current.id).then((answer) => {
        if (currentRef.current?.id !== current.id) return
        const card = shownCard(answer.card)
        const saved = loadReturnState()
        if (saved?.cardId === current.id) {
          clearReturnState()
          if (saved.revision === revision(card)) setRestore(saved)
          else setChangedMeanwhile(true)
        }
        rememberCard(card)
        setDetail((previous) => {
          if (previous && previous.id === card.id && revision(previous) !== revision(card)) {
            setChangedMeanwhile(true)
          }
          return card
        })
        const queued = queue?.cards.find((item) => item.id === current.id) ?? current
        if (versionsDiffer(queued, card)) setChangedMeanwhile(true)
      }).catch((err: unknown) => {
        if (currentRef.current?.id === current.id) setCardError(errorMessage(err, 'Could not load this card.'))
      })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [client, current?.id, queue, busy])

  useEffect(() => {
    approveIntent.current = null
    skipIntent.current = null
    refreshIntent.current = null
    setRefreshing(false)
    setCardError(null)
    setSkipError(null)
    setStagedApproval(false)
  }, [current?.id])

  useEffect(() => {
    if (!current?.id) {
      setDetail(null)
      return
    }
    const cardId = current.id
    let cancelled = false
    const cached = detailCache.current.get(cardId)
    if (cached) {
      const saved = returning.current
      returning.current = null
      if (saved?.cardId === cardId) {
        if (saved.revision === revision(cached)) setRestore(saved)
        else setChangedMeanwhile(true)
      }
      const queued = currentRef.current
      if (queued && versionsDiffer(queued, cached)) setChangedMeanwhile(true)
      setDetail(cached)
    }
    void client.loadCard(cardId).then(async (answer) => {
      if (cancelled) return
      const card = shownCard(answer.card)
      rememberCard(card)
      const saved = returning.current
      returning.current = null
      if (saved?.cardId === cardId) {
        if (saved.revision === revision(card)) setRestore(saved)
        else setChangedMeanwhile(true)
      }
      const queued = currentRef.current
      if (queued && versionsDiffer(queued, card)) {
        setChangedMeanwhile(true)
        if (versionReloadFor.current !== cardId) {
          versionReloadFor.current = cardId
          await reloadBoth(cardId)
          return
        }
      }
      setDetail(card)
    }).catch((err: unknown) => {
      if (!cancelled && !detailCache.current.get(cardId)) setCardError(errorMessage(err, 'Could not load this card.'))
    })
    return () => {
      cancelled = true
    }
  }, [client, current?.id])

  const listScroll = useRef(0)

  const openFlow = (cards: QueueCard[], index = 0) => {
    if (cards.length === 0) return
    listScroll.current = window.scrollY
    try { window.scrollTo(0, 0) } catch { /* jsdom has no scroll */ }
    setFlow(cards)
    setPos(Math.min(Math.max(index, 0), cards.length - 1))
    setStagedApproval(false)
    setChangedMeanwhile(false)
    setCardError(null)
  }

  const closeDetail = () => {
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

  const advance = () => {
    setChangedMeanwhile(false)
    setSkipOpen(false)
    setStagedApproval(false)
    setSkipError(null)
    setCardError(null)
    setRestore(null)
    clearReturnState()
    if (pos + 1 >= flow.length) {
      setSkipOpen(false)
      setFlow([])
      setPos(0)
      setDetail(null)
      clearReturnState()
      dropCardHistory()
      return
    }
    setPos(pos + 1)
  }

  const guardSend = async (): Promise<boolean> => {
    if (!detailReady || !detail || !current) return false
    if (versionsDiffer(current, detail)) {
      setChangedMeanwhile(true)
      await reloadBoth(current.id).catch((err: unknown) => setCardError(errorMessage(err, 'Could not refresh this card.')))
      return false
    }
    return true
  }

  const runApprove = async () => {
    if (!liveQueue || !detail || !current) return
    if (busy || !actionsEnabled || detail.stale || detail.hold) return
    if (!detail.destination) {
      setCardError(detail.finding.questionIncomplete ? QUESTION_INCOMPLETE : 'No destination is recorded.')
      return
    }
    if (!(await guardSend())) return
    const items = [approvalItem(detail)]
    const intent = intentFor(approveIntent, [liveQueue.snapshotId, items], approvalIds)
    setBusy(true)
    setCardError(null)
    try {
      const nextReceipts = await client.approve(
        items,
        liveQueue.snapshotId,
        intent,
        readTakenOut()[detail.id] ? 'topic' : 'single',
      )
      const item = nextReceipts.find((receipt) => receipt.id === detail.id)
      if (item?.result === 'accepted') {
        approveIntent.current = null
        const taken = readTakenOut()
        delete taken[item.id]
        writeTakenOut(taken)
        markHandled([item.id])
        const text = (item.receipt && /Jira/.test(item.receipt)
          ? item.receipt
          : `${item.id} moved to ${item.destination ?? detail.destination} in Jira. If this was a mistake, move it back to Ready for Review in Jira.`
        ).replace(/\.{2,}/g, '.')
        setMessage(text)
        if (pos + 1 >= flow.length) setFinished({ text })
        advance()
        setBusy(false)
        void refreshQueue()
        return
      }
      if (item?.result === 'failed' || item?.result === 'skipped') {
        approveIntent.current = null
        void refreshQueue()
      }
      setCardError(item?.reason ?? `Approval result: ${item?.result ?? 'uncertain'}.`)
    } catch (err: unknown) {
      if (err instanceof SelectionChanged) {
        approveIntent.current = null
        setStagedApproval(false)
        setChangedMeanwhile(true)
        await reloadBoth(detail.id).catch(() => setQueueError('Could not refresh the queue.'))
        return
      }
      setCardError(errorMessage(err, 'Approval was refused.'))
    } finally {
      setBusy(false)
    }
  }

  const runSkip = async (path: 'later' | 'more_evidence' | 'request_changes', note: string | null) => {
    if (!actionsEnabled || busy || !detail || detail.stale || !current) return
    if (!(await guardSend())) return
    const sendBack = path === 'more_evidence' || path === 'request_changes'
    const reason = path === 'more_evidence' && note ? `Proof missing: ${note}` : note
    const writePath = sendBack ? 'request_changes' : path
    const operationId = intentFor(skipIntent, [detail.id, detail.reviewCycleId, revision(detail), writePath, reason], newOperationId)
    setBusy(true)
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
      })
      if (receipt.result === 'failed' || receipt.result === 'uncertain') {
        if (receipt.result === 'failed') {
          skipIntent.current = null
          void refreshQueue()
        }
        setSkipError(receipt.reason ?? `Skip result: ${receipt.result}.`)
        return
      }
      skipIntent.current = null
      const taken = readTakenOut()
      delete taken[detail.id]
      writeTakenOut(taken)
      markHandled([detail.id])
      const savedReason = (receipt.reason ?? reason)?.trim().replace(/\.+$/, '').replace(/\.{2,}/g, '.')
      const text = sendBack
        ? `${detail.id} moved to Queued in Jira with your reason${savedReason ? `: ${savedReason}` : ''}. If this was a mistake, move it back to Ready for Review in Jira.`
        : path === 'later'
          ? `${detail.id} stays in Ready for Review. Show it again to put it back on your list.`
          : receipt.receipt ?? receipt.reason ?? 'Evidence check status unavailable.'
      setMessage(text)
      if (pos + 1 >= flow.length) setFinished({ text, later: path === 'later' ? { cardId: detail.id, skipId: operationId } : undefined })
      advance()
      setBusy(false)
      void refreshQueue()
      return
    } catch (err: unknown) {
      void refreshQueue()
      setSkipError(errorMessage(err, 'Skip was refused.'))
    } finally {
      setBusy(false)
    }
  }

  if (queueError && !liveQueue) {
    return (
      <main>
        {client.sample && <TestRecordsBand />}
        <p className="empty">{queueError}</p>
        <button className="btn" type="button" onClick={() => {
          setQueueError(null)
          void client.loadQueue(setReadingCount, true).then(next => {
            setQueue(next)
          }).catch((err: unknown) => setQueueError(errorMessage(err, 'The review queue could not be read.')))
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
    void client.restoreSkip(cardId, skipId).then(async () => {
      setFinished(null)
      setMessage(null)
      await refreshQueue()
    }).catch(async (err: unknown) => {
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
  return (
    <>
      {!current && liveQueue.sample && <TestRecordsBand />}
      {!current && finished && (
        <main>
          <p className="empty" role="status">{finished.text}</p>
          {finished.later && !liveQueue.cards.some(card => card.skipId === finished.later?.skipId) ? (
            <button className="btn" type="button" onClick={() => {
              const { cardId, skipId } = finished.later!
              restoreSkip(cardId, skipId)
            }}>Show it again</button>
          ) : null}
          <button className="btn" type="button" onClick={() => { setFinished(null); setMessage(null) }}>Back to queue</button>
        </main>
      )}
      {!current && !finished && message && <div className="toast" role="status">{message}</div>}
      {queueError && <p role="alert">{queueError} <button onClick={() => void refreshQueue()}>Try again</button></p>}
      <QueueView
        answer={liveQueue}
        onRestore={restoreSkip}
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
        onReview={() => openFlow(needsInput(liveQueue.cards))}
        onApproveBatch={() => {
          setReceipts(null)
          setBatchError(null)
          batchIntent.current = null
          setBatch({ cards: selected, snapshotId: liveQueue.snapshotId })
        }}
        onLookTopic={(group) => {
          setTopic(group)
          setTopicReceipts(null)
          setTopicError(null)
          setTopicProgress(null)
          topicIntent.current = null
          setTopicTicks(previous => previous[group.name] ? previous : {
            ...previous, [group.name]: Object.fromEntries(group.cards.map(card => [card.id, true])),
          })
        }}
        onOpenCard={(card) => {
          if (liveQueue.takenOut?.some(item => item.id === card.id) || card.group === 'gathering') return openFlow([card])
          const items = card.group === 'needs_input'
            ? needsInput(liveQueue.cards)
            : recommended(liveQueue.cards)
          openFlow(items, Math.max(0, items.findIndex((item) => item.id === card.id)))
        }}
      />
      {current && !detailReady ? (
        <dialog className="reading" ref={node => { if (node && !node.open) node.showModal() }}
          aria-label={cardError ? current.title : 'Loading card'} onCancel={() => {
            closeDetail()
            dropCardHistory()
          }}>
          {message && <div className="toast" role="status">{message}</div>}
          <nav>
            {liveQueue.sample && <TestRecordsBand />}
            <div className="wrap">
              <button type="button" onClick={() => {
                closeDetail()
                dropCardHistory()
              }}>
                Queue
              </button>
              <span className="progress">
                {pos + 1} of {flow.length}
              </span>
            </div>
          </nav>
          <section className="wrap body">
            <h2>{current.title}</h2>
            {cardError ? <>
              <p role="alert">{current.readReason ?? cardError}</p>
              <div className="cite">
                <ContextAnchor link={{ label: 'Open in Jira', url: current.cardUrl, unavailableReason: 'Link unavailable' }} />
              </div>
            </> : <p className="subtitle" role="status">Opening this card. It takes about ten seconds.</p>}
          </section>
          {cardError && <footer><div className="wrap">
            <button type="button" className="btn" onClick={advance}>
              {pos + 1 < flow.length ? 'Next card' : 'Back to queue'}
            </button>
          </div></footer>}
        </dialog>
      ) : null}
      {detailReady && detail ? (
        <DetailView
          key={`detail-${detail.id}-${revision(detail)}`}
          card={detail}
          sample={liveQueue.sample}
          gathering={!readTakenOut()[detail.id] && (current?.group === 'gathering' || detail.gathering)}
          fromTopic={Boolean(readTakenOut()[detail.id])}
          actionsEnabled={actionsEnabled}
          actionsNotice={liveQueue.liveActionsNotice === LIVE_ACTIONS_OFF_MESSAGE ? null : liveQueue.liveActionsNotice}
          position={pos + 1}
          total={flow.length}
          changedMeanwhile={changedMeanwhile}
          stagedApproval={stagedApproval}
          restore={restore}
          busy={busy}
          actionError={cardError}
          receiptMessage={message}
          refreshing={refreshing}
          onClose={() => {
            closeDetail()
            dropCardHistory()
          }}
          onSkip={() => { if (actionsEnabled && !busy) setSkipOpen(true) }}
          onStageApproval={() => setStagedApproval(true)}
          onApprove={() => {
            void runApprove()
          }}
          onRefreshEvidence={() => {
            if (!detailReady || !detail) return
            const operationId = intentFor(refreshIntent, [detail.id, detail.packetVersion], newOperationId)
            setRefreshing(true)
            setCardError(null)
            void client.refreshEvidence(detail.id, operationId).then((answer) => {
              if (currentRef.current?.id !== detail.id) return
              refreshIntent.current = null
              const card = shownCard(answer.card)
              if (card.packetVersion !== detail.packetVersion) setChangedMeanwhile(true)
              setDetail(card)
              if (card.reviewRun.state !== 'running') void refreshQueue()
            }).catch((err: unknown) => {
              if (currentRef.current?.id !== detail.id) return
              setCardError(errorMessage(err, 'Could not refresh evidence.'))
            }).finally(() => {
              if (currentRef.current?.id === detail.id) setRefreshing(false)
            })
          }}
          onLeaveForEvidence={(snapshot) => {
            saveReturnState({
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
            setBatch({ cards: remaining, snapshotId: liveQueue.snapshotId })
          }}
        />
      ) : null}
      {skipOpen && detailReady && detail ? (
        <SkipSheet
          key={`skip-${detail.id}`}
          cardId={detail.id}
          busy={busy}
          error={skipError}
          onCancel={() => {
            if (busy) return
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
          busy={busy}
          error={batchError}
          onRemove={(id) => {
            const kept = batch.cards.filter(card => card.id !== id)
            setSelection(versions(kept))
            setBatch({ ...batch, cards: kept })
          }}
          onCancel={() => {
            if (busy) return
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
            setBusy(true)
            setBatchError(null)
            void client.approve(
              items, batch.snapshotId, intent, 'batch',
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
                setMessage('The selection changed. Review the cards again.')
                if (current) {
                  setChangedMeanwhile(true)
                  await reloadBoth(current.id).catch(() => setQueueError('Could not refresh the queue.'))
                } else await refreshQueue()
                return
              }
              setBatchError(errorMessage(err, 'Batch approval was refused.'))
            }).finally(() => {
              setBusy(false)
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
      {topic ? (
        <TopicDialog
          topic={topic}
          ticked={topicTicks[topic.name] ?? Object.fromEntries(topic.cards.map(card => [card.id, true]))}
          receipts={topicReceipts}
          progress={topicProgress}
          actionsEnabled={Boolean(liveQueue.sample || (liveQueue.liveActionsEnabled && topic.cards.filter(card => topicTicks[topic.name]?.[card.id] !== false).every(card => card.liveActionAllowed)))}
          reading={Boolean(liveQueue.topicsReading) || topic.cards.some(card => !card.packetVersion)}
          liveActionsNotice={liveQueue.liveActionsNotice}
          busy={busy}
          error={topicError}
          onToggle={(id) => {
            setTopicTicks(previous => ({
              ...previous,
              [topic.name]: { ...(previous[topic.name] ?? Object.fromEntries(topic.cards.map(card => [card.id, true]))),
                [id]: previous[topic.name]?.[id] === false },
            }))
          }}
          onCancel={() => {
            if (busy) return
            setTopic(null)
            setTopicError(null)
            topicIntent.current = null
            leaveOverlay()
          }}
          onConfirm={() => {
            const chosen = topic.cards.filter(card => topicTicks[topic.name]?.[card.id] !== false)
            const leftOut = topic.cards.filter(card => topicTicks[topic.name]?.[card.id] === false)
            if (!chosen.length) return
            if (!(liveQueue.sample || (liveQueue.liveActionsEnabled && chosen.every(card => card.liveActionAllowed !== false)))) return
            if (leftOut.length) {
              const taken = readTakenOut()
              for (const card of leftOut) taken[card.id] = {
                textVersion: card.textVersion ?? '', line: card.line, destination: card.destination, title: card.title,
              }
              writeTakenOut(taken)
            }
            const items = chosen.map(card => ({
              resultVersion: card.resultVersion, textVersion: card.textVersion, commentMarks: card.commentMarks ?? [],
              id: card.id, packetVersion: card.packetVersion!, destination: card.destination,
              verdictAt: card.verdictAt ?? null, ownerQuestion: card.ownerQuestion ?? null,
            }))
            const intent = intentFor(topicIntent, [liveQueue.snapshotId, items], approvalIds)
            setBusy(true)
            setTopicError(null)
            sessionStorage.setItem(TOPIC_OP, intent.approveOperationId)
            const poll = window.setInterval(() => {
              void client.readOperation?.(intent.approveOperationId).then(receipts => {
                if (!receipts) return
                const done = receipts.filter(item => item.result !== 'uncertain').length
                setTopicProgress(`${done} of ${receipts.length} done`)
              }).catch(() => {})
            }, 400)
            void client.approve(items, liveQueue.snapshotId, intent, 'topic').then(async (nextReceipts) => {
              window.clearInterval(poll)
              let receipts = nextReceipts
              if (receipts.some(item => item.result === 'uncertain')) {
                receipts = await client.readOperation?.(intent.approveOperationId).catch(() => receipts) ?? receipts
              }
              sessionStorage.removeItem(TOPIC_OP)
              setTopicProgress(null)
              setTopicReceipts(receipts)
              topicIntent.current = null
              const accepted = receipts.filter(item => item.result === 'accepted').map(item => item.id)
              markHandled(accepted)
              const next = await refreshQueue()
              const left = next?.topics.find(group => group.name === topic.name)
              if (left) setTopic(left)
            }).catch(async (err: unknown) => {
              window.clearInterval(poll)
              const receipts = await client.readOperation?.(intent.approveOperationId).catch(() => null)
              if (receipts?.every(item => item.result !== 'uncertain')) {
                sessionStorage.removeItem(TOPIC_OP)
                setTopicProgress(null)
                setTopicReceipts(receipts)
                await refreshQueue()
                return
              }
              setTopicError(errorMessage(err, 'The cards could not be accepted.'))
              const next = await refreshQueue()
              const left = next?.topics.find(group => group.name === topic.name)
              if (left) setTopic(left)
            }).finally(() => {
              setBusy(false)
            })
          }}
          onCloseReceipts={() => {
            setTopic(null)
            setTopicReceipts(null)
            setTopicError(null)
            setTopicProgress(null)
            topicIntent.current = null
          }}
        />
      ) : null}
    </>
  )
}
