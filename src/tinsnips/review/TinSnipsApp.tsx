import { useCallback, useEffect, useRef, useState } from 'react'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { LIVE_ACTIONS_OFF_MESSAGE } from '../../shared/tinsnipsApi'
import { BatchDialog } from './BatchDialog'
import { SelectionChanged, type ApproveIntent, type TinSnipsClient } from './client'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { errorMessage, newOperationId } from './operationId'
import { ContextAnchor, sameOriginMediaUrl } from './links'
import { Icon } from './icons'
import { QueueView } from './QueueView'
import { needsInput, recommended } from './queue'
import { clearReturnState, loadReturnState, saveReturnState } from './returnState'
import { TestRecordsBand } from './TestRecordsBand'
import { SkipSheet } from './SkipSheet'
import type { CardDetail, CardReceipt, QueueAnswer, QueueCard, QueueFilter } from './types'
import './tinsnips.css'

function intentFor<T>(ref: { current: { key: string; value: T } | null }, input: unknown, create: () => T) {
  const key = JSON.stringify(input)
  if (ref.current?.key !== key) ref.current = { key, value: create() }
  return ref.current.value
}

function approvalIds(): ApproveIntent {
  return { selectionOperationId: newOperationId(), approveOperationId: newOperationId() }
}

const selectionVersion = (card: QueueCard | CardDetail) => JSON.stringify([card.packetVersion, card.verdictAt, card.ownerQuestion])
const approvalItem = (card: QueueCard | CardDetail) => ({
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
  const [batchCards, setBatchCards] = useState<QueueCard[] | null>(null)
  const [selection, setSelection] = useState<Record<string, string | null> | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [receipts, setReceipts] = useState<CardReceipt[] | null>(null)
  const [stagedApproval, setStagedApproval] = useState(false)
  const [restore, setRestore] = useState<PlaybackSnapshot | null>(null)
  const [changedMeanwhile, setChangedMeanwhile] = useState(false)
  const [busy, setBusy] = useState(false)
  const [finished, setFinished] = useState<{ text: string; restoreId: string | null } | null>(null)
  const current = flow[pos] ?? null
  const currentRef = useRef(current)
  currentRef.current = current
  const liveQueue = queue
  const cardActions = (card: QueueCard | CardDetail | null) => {
    if (!liveQueue) return false
    if (liveQueue.sample) return true
    if (!liveQueue.liveActionsEnabled) return false
    if (!card) return false
    const queued = liveQueue.cards.find(item => item.id === card.id)
    return queued?.liveActionAllowed !== false
  }
  const actionsEnabled = cardActions(current) || Boolean(liveQueue?.sample)
  const detailReady = Boolean(detail && current && detail.id === current.id)
  const approveIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const skipIntent = useRef<{ key: string; value: string } | null>(null)
  const refreshIntent = useRef<{ key: string; value: string } | null>(null)
  const batchIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const versionReloadFor = useRef<string | null>(null)
  const restored = useRef(false)
  const returning = useRef<ReturnType<typeof loadReturnState>>(null)
  const onRestoreUsed = useCallback(() => setRestore(null), [])
  const detailCache = useRef(new Map<string, CardDetail>())
  const prefetched = useRef(false)

  const applyQueue = (next: QueueAnswer, quiet: boolean) => {
    setQueue(previous => {
      if (!quiet || !previous) return next
      return next
    })
    setFlow(items => items.map(item => next.cards.find(card => card.id === item.id) ?? item))
  }

  const reloadQueue = async (wait = false) => {
    const next = await client.loadQueue(undefined, wait)
    setQueueError(null)
    applyQueue(next, Boolean(queue))
    return next
  }

  const refreshQueue = () => reloadQueue().catch((err: unknown) => {
    setQueueError(errorMessage(err, 'Could not refresh the queue.'))
    return null
  })

  const markHandled = (ids: string[]) => {
    // A failed queue read must not put a completed operation back into the batch.
    setQueue(previous => {
      if (!previous) return null
      const cards = previous.cards.filter(card => !ids.includes(card.id))
      return { ...previous, cards, counts: {
        ...previous.counts, needs: needsInput(cards).length, recommended: recommended(cards).length,
      } }
    })
  }

  const rememberCard = (card: CardDetail) => {
    detailCache.current.set(card.id, card)
  }

  const reloadCard = async (cardId: string) => {
    const answer = await client.loadCard(cardId)
    rememberCard(answer.card)
    if (currentRef.current?.id === cardId) setDetail(answer.card)
    return answer.card
  }

  const reloadBoth = async (cardId: string) => {
    const next = await reloadQueue()
    setFlow((items) => items.map((item) => next.cards.find((card) => card.id === item.id) ?? item))
    const card = await reloadCard(cardId)
    const fresh = next.cards.find((item) => item.id === cardId) ?? null
    if (versionsDiffer(fresh, card)) setChangedMeanwhile(true)
  }

  useEffect(() => {
    if (initialRead.current === client) return
    initialRead.current = client
    void client.loadQueue(setReadingCount).then(next => {
      setQueue(next)
      setQueueError(null)
      if (next.refreshing || (next.ageMs ?? 0) > 0) {
        void client.loadQueue(undefined, true).then(fresh => {
          applyQueue(fresh, true)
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
        rememberCard(answer.card)
      }).catch(() => {})
    }
  }, [client, queue])

  useEffect(() => {
    if (!queue || restored.current) return
    restored.current = true
    const saved = loadReturnState()
    if (!saved || (saved.sample !== undefined && saved.sample !== queue.sample)) return
    clearReturnState()
    const card = queue.cards.find(item => item.id === saved.cardId)
    if (!card) {
      setQueueError('The card you were reviewing is no longer in the queue.')
      return
    }
    const items = saved.flowIds
      ? saved.flowIds.flatMap(id => queue.cards.filter(item => item.id === id))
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
        if (detail.packetVersion !== answer.card.packetVersion) setChangedMeanwhile(true)
        setDetail(answer.card)
        if (answer.card.reviewRun.state !== 'running') {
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
        const saved = loadReturnState()
        if (saved?.cardId === current.id) {
          clearReturnState()
          if (saved.revision === revision(answer.card)) setRestore(saved)
          else setChangedMeanwhile(true)
        }
        rememberCard(answer.card)
        setDetail((previous) => {
          if (previous && previous.id === answer.card.id && revision(previous) !== revision(answer.card)) {
            setChangedMeanwhile(true)
          }
          return answer.card
        })
        const queued = queue?.cards.find((item) => item.id === current.id) ?? current
        if (versionsDiffer(queued, answer.card)) setChangedMeanwhile(true)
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
      rememberCard(answer.card)
      const saved = returning.current
      returning.current = null
      if (saved?.cardId === cardId) {
        if (saved.revision === revision(answer.card)) setRestore(saved)
        else setChangedMeanwhile(true)
      }
      const queued = currentRef.current
      if (queued && versionsDiffer(queued, answer.card)) {
        setChangedMeanwhile(true)
        if (versionReloadFor.current !== cardId) {
          versionReloadFor.current = cardId
          await reloadBoth(cardId)
          return
        }
      }
      setDetail(answer.card)
    }).catch((err: unknown) => {
      if (!cancelled && !detailCache.current.get(cardId)) setCardError(errorMessage(err, 'Could not load this card.'))
    })
    return () => {
      cancelled = true
    }
  }, [client, current?.id])

  const openFlow = (cards: QueueCard[], index = 0) => {
    if (cards.length === 0) return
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
    if (busy || !actionsEnabled || detail.hold) return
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
        'single',
      )
      const item = nextReceipts.find((receipt) => receipt.id === detail.id)
      if (item?.result === 'accepted') {
        approveIntent.current = null
        markHandled([item.id])
        const text = item.receipt && /Jira/.test(item.receipt)
          ? item.receipt
          : `${item.id} moved to ${item.destination ?? detail.destination} in Jira. If this was a mistake, move it back to Ready for Review in Jira.`
        setMessage(text)
        if (pos + 1 >= flow.length) setFinished({ text, restoreId: null })
        advance()
        setBusy(false)
        void refreshQueue()
        return
      }
      if (item?.result === 'failed' || item?.result === 'skipped') approveIntent.current = null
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
    if (!actionsEnabled || busy || !detail || !current) return
    if (!(await guardSend())) return
    const operationId = intentFor(skipIntent, [detail.id, detail.reviewCycleId, detail.packetVersion, path, note], newOperationId)
    setBusy(true)
    setSkipError(null)
    try {
      const receipt = await client.skip({
        cardId: detail.id,
        reviewCycleId: detail.reviewCycleId,
        packetVersion: detail.packetVersion,
        path,
        note,
        operationId,
      })
      if (receipt.result === 'failed' || receipt.result === 'uncertain') {
        if (receipt.result === 'failed') skipIntent.current = null
        setSkipError(receipt.reason ?? `Skip result: ${receipt.result}.`)
        return
      }
      skipIntent.current = null
      markHandled([detail.id])
      const reason = receipt.reason?.trim().replace(/\.+$/, '')
      const text = path === 'request_changes'
        ? `${detail.id} moved to Queued in Jira with your reason${reason ? `: ${reason}` : ''}. If this was a mistake, move it back to Ready for Review in Jira.`
        : path === 'later'
          ? `${detail.id} stays in Ready for Review. Show it again to put it back on your list.`
          : `${detail.id} stays in Ready for Review while more evidence is gathered.`
      setMessage(text)
      if (pos + 1 >= flow.length) setFinished({ text, restoreId: path === 'later' ? detail.id : null })
      advance()
      setBusy(false)
      void refreshQueue()
      return
    } catch (err: unknown) {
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
          void client.loadQueue(setReadingCount).then(next => {
            setQueue(next)
            if (next.refreshing || (next.ageMs ?? 0) > 0) void client.loadQueue(undefined, true).then(fresh => applyQueue(fresh, true)).catch(() => {})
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
          {finished.restoreId ? (
            <button className="btn" type="button" onClick={() => {
              const id = finished.restoreId!
              void client.restoreSkip(id).then(async () => {
                setFinished(null)
                setMessage(null)
                await refreshQueue()
              }).catch((err: unknown) => setQueueError(errorMessage(err, 'The card could not be shown again.')))
            }}>Show it again</button>
          ) : null}
          <button className="btn" type="button" onClick={() => { setFinished(null); setMessage(null) }}>Back to queue</button>
        </main>
      )}
      {!current && !finished && message && <div className="toast" role="status">{message}</div>}
      {queueError && <p role="alert">{queueError} <button onClick={() => void refreshQueue()}>Try again</button></p>}
      <QueueView
        answer={liveQueue}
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
        onSpotCheck={() => openFlow(recommended(liveQueue.cards))}
        onApproveBatch={() => {
          setReceipts(null)
          setBatchError(null)
          batchIntent.current = null
          setBatchCards(selected)
        }}
        onOpenCard={(card) => {
          if (card.group === 'gathering') return openFlow([card])
          const items = card.group === 'needs_input'
            ? needsInput(liveQueue.cards)
            : recommended(liveQueue.cards)
          openFlow(items, Math.max(0, items.findIndex((item) => item.id === card.id)))
        }}
      />
      {current && !detailReady ? (
        <dialog className="reading" ref={node => { if (node && !node.open) node.showModal() }}
          aria-label={current.preparedTitle ?? current.title} onCancel={closeDetail}>
          {message && <div className="toast" role="status">{message}</div>}
          <nav>
            {liveQueue.sample && <TestRecordsBand />}
            <div className="wrap">
              <button type="button" onClick={closeDetail}>
                <Icon id="close" size={18} /> Queue
              </button>
              {flow.length > 1 ? <span className="progress">
                {pos + 1} of {flow.length}
              </span> : <span />}
              <small />
            </div>
          </nav>
          <section className="wrap body">
            {current.group === 'gathering' ? null : (() => {
              const clipSrc = sameOriginMediaUrl(current.clipUrl)
                ?? (liveQueue.sample ? null : sameOriginMediaUrl(`/api/tinsnips/media/${encodeURIComponent(current.id)}/prepared`))
              const poster = sameOriginMediaUrl(current.poster)
                ?? (liveQueue.sample ? null : sameOriginMediaUrl(`/api/tinsnips/media/${encodeURIComponent(current.id)}/prepared-poster`))
              if (!clipSrc && !poster) return null
              return (
                <figure className="jump" id="visual">
                  <div className={clipSrc?.includes('/prepared') ? 'viewer prepared-clip' : 'viewer'}>
                    {clipSrc ? (
                      <video playsInline controls muted={false} preload="metadata" src={clipSrc} poster={poster ?? undefined} aria-label="Clip" />
                    ) : (
                      <img alt="" src={poster!} />
                    )}
                  </div>
                </figure>
              )
            })()}
            <h2>{current.preparedTitle ?? current.title}</h2>
            {current.group === 'gathering' ? <p className="notice">This card is still being prepared.</p> : current.ownerNote ? (
              <div className="owner-note">
                <div><strong>You asked for</strong><p>{current.ownerNote.askedFor}</p></div>
                <div><strong>You got</strong><p>{current.ownerNote.got}</p></div>
                {current.ownerNote.notPerfect ? <div><strong>Still open</strong><p>{current.ownerNote.notPerfect}</p></div> : null}
                <div className="question"><strong>{current.ownerNote.question}</strong></div>
              </div>
            ) : null}
            {cardError ? <>
              <p role="alert">{current.readReason ?? cardError}</p>
              <div className="cite">
                <ContextAnchor link={{ label: 'Open in Jira', url: current.cardUrl, unavailableReason: 'Link unavailable' }} />
              </div>
            </> : null}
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
          gathering={current?.group === 'gathering' || detail.gathering}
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
          onClose={closeDetail}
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
              if (answer.card.packetVersion !== detail.packetVersion) setChangedMeanwhile(true)
              setDetail(answer.card)
              if (answer.card.reviewRun.state !== 'running') void refreshQueue()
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
            setBatchCards(remaining)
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
            if (!busy) setSkipOpen(false)
          }}
          onLater={() => {
            void runSkip('later', null)
          }}
          onNote={(path, note) => {
            void runSkip(path, note)
          }}
        />
      ) : null}
      {batchCards ? (
        <BatchDialog
          cards={batchCards}
          receipts={receipts}
          actionsEnabled={Boolean(liveQueue.sample || (liveQueue.liveActionsEnabled && batchCards.every(card => card.liveActionAllowed)))}
          liveActionsNotice={liveQueue.liveActionsNotice}
          busy={busy}
          error={batchError}
          onRemove={(id) => {
            const kept = batchCards.filter(card => card.id !== id)
            setSelection(versions(kept))
            setBatchCards(kept)
          }}
          onCancel={() => {
            if (busy) return
            setBatchCards(null)
            setReceipts(null)
            setBatchError(null)
            batchIntent.current = null
          }}
          onConfirm={() => {
            if (!batchCards.length) return
            if (!(liveQueue.sample || (liveQueue.liveActionsEnabled && batchCards.every(card => card.liveActionAllowed !== false)))) return
            if (batchCards.some((card) => !card.packetVersion)) {
              setBatchError('A selected card is missing its version.')
              return
            }
            const items = batchCards.map(approvalItem)
            const intent = intentFor(batchIntent, [liveQueue.snapshotId, items], approvalIds)
            setBusy(true)
            setBatchError(null)
            void client.approve(
              items, liveQueue.snapshotId, intent, 'batch',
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
                setBatchCards(null)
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
            setBatchCards(null)
            setReceipts(null)
            setBatchError(null)
            batchIntent.current = null
          }}
        />
      ) : null}
    </>
  )
}
