import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BatchDialog } from './BatchDialog'
import { SelectionChanged, type ApproveIntent, type TinSnipsClient } from './client'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { errorMessage, newOperationId } from './operationId'
import { QueueView } from './QueueView'
import { needsInput, recommended } from './queue'
import { clearReturnState, loadReturnState, saveReturnState } from './returnState'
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

function versionsDiffer(queueCard: QueueCard | null, detail: CardDetail | null): boolean {
  if (!queueCard?.packetVersion || !detail) return false
  return detail.packetVersion !== queueCard.packetVersion
}

export function TinSnipsApp({ client }: { client: TinSnipsClient }) {
  const [queue, setQueue] = useState<QueueAnswer | null>(null)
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
  const [receipts, setReceipts] = useState<CardReceipt[] | null>(null)
  const [stagedApproval, setStagedApproval] = useState(false)
  const [restore, setRestore] = useState<PlaybackSnapshot | null>(null)
  const [changedMeanwhile, setChangedMeanwhile] = useState(false)
  const [busy, setBusy] = useState(false)
  const current = flow[pos] ?? null
  const currentRef = useRef(current)
  currentRef.current = current
  const liveQueue = useMemo(() => queue, [queue])
  const actionsEnabled = Boolean(liveQueue && (liveQueue.sample || liveQueue.liveActionsEnabled))
  const detailReady = Boolean(detail && current && detail.id === current.id)
  const approveIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const skipIntent = useRef<{ key: string; value: string } | null>(null)
  const refreshIntent = useRef<{ key: string; value: string } | null>(null)
  const batchIntent = useRef<{ key: string; value: ApproveIntent } | null>(null)
  const versionReloadFor = useRef<string | null>(null)
  const onRestoreUsed = useCallback(() => setRestore(null), [])

  const reloadQueue = async () => {
    const next = await client.loadQueue()
    setQueueError(null)
    setQueue(next)
    return next
  }

  const refreshQueue = () => reloadQueue().catch((err: unknown) => {
    setQueueError(errorMessage(err, 'Could not refresh the queue.'))
    return null
  })

  const reloadCard = async (cardId: string) => {
    const answer = await client.loadCard(cardId)
    if (currentRef.current?.id === cardId) setDetail(answer.card)
    return answer.card
  }

  const reloadBoth = async (cardId: string) => {
    const next = await reloadQueue()
    setFlow((items) => items.map((item) => next.cards.find((card) => card.id === item.id) ?? item))
    const card = await reloadCard(cardId)
    const fresh = next.cards.find((item) => item.id === cardId) ?? null
    if (versionsDiffer(fresh, card)) setChangedMeanwhile(true)
    return { queue: next, card, fresh }
  }

  useEffect(() => {
    void reloadQueue().catch((err: unknown) => {
      setQueueError(errorMessage(err, 'Could not load the review queue.'))
    })
  }, [client])

  useEffect(() => {
    if (!queue) return
    const saved = loadReturnState()
    if (!saved) return
    const card = queue.cards.find((item) => item.id === saved.cardId)
    if (!card) return
    const items = needsInput(queue.cards).some((item) => item.id === card.id)
      ? needsInput(queue.cards)
      : recommended(queue.cards)
    setFlow(items)
    setPos(Math.max(0, items.findIndex((item) => item.id === card.id)))
    setRestore({ playback: saved.playback, chapterId: saved.chapterId, timeS: saved.timeS, playing: saved.playing })
    if (saved.selectedIds.length) {
      setBatchCards(queue.cards.filter((item) => saved.selectedIds.includes(item.id)))
    }
    void client.loadCard(card.id).then((answer) => {
      setDetail(answer.card)
      setChangedMeanwhile(answer.card.revision !== saved.revision)
    })
    clearReturnState()
  }, [client, queue])

  useEffect(() => {
    if (!current) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      void client.loadCard(current.id).then((answer) => {
        if (currentRef.current?.id !== current.id) return
        setDetail((previous) => {
          if (previous && previous.id === answer.card.id && previous.packetVersion !== answer.card.packetVersion) {
            setChangedMeanwhile(true)
          }
          return answer.card
        })
        const queued = queue?.cards.find((item) => item.id === current.id) ?? current
        if (versionsDiffer(queued, answer.card)) setChangedMeanwhile(true)
      }).catch((err: unknown) => {
        setCardError(errorMessage(err, 'Could not load this card.'))
      })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [client, current?.id, queue])

  useEffect(() => {
    approveIntent.current = null
    skipIntent.current = null
    refreshIntent.current = null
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
    void client.loadCard(cardId).then(async (answer) => {
      if (cancelled) return
      const queued = currentRef.current
      if (queued && versionsDiffer(queued, answer.card)) {
        setChangedMeanwhile(true)
        if (versionReloadFor.current !== cardId) {
          versionReloadFor.current = cardId
          const again = await reloadBoth(cardId)
          if (!cancelled) setDetail(again.card)
          return
        }
      }
      setDetail(answer.card)
    }).catch((err: unknown) => {
      if (!cancelled) setCardError(errorMessage(err, 'Could not load this card.'))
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
    clearReturnState()
  }

  const advance = () => {
    setSkipOpen(false)
    setStagedApproval(false)
    setSkipError(null)
    setCardError(null)
    setRestore(null)
    clearReturnState()
    if (pos + 1 >= flow.length) {
      closeDetail()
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
      setCardError('No destination is recorded.')
      return
    }
    if (!(await guardSend())) return
    const items = [{ id: detail.id, packetVersion: detail.packetVersion, destination: detail.destination }]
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
        advance()
        await refreshQueue()
        return
      }
      setCardError(item?.reason ?? `Approval result: ${item?.result ?? 'uncertain'}.`)
    } catch (err: unknown) {
      if (err instanceof SelectionChanged) {
        approveIntent.current = null
        setChangedMeanwhile(true)
        await reloadBoth(detail.id).catch(() => setQueueError('Could not refresh the queue.'))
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
        setSkipError(receipt.reason ?? `Skip result: ${receipt.result}.`)
        return
      }
      skipIntent.current = null
      advance()
      await refreshQueue()
    } catch (err: unknown) {
      setSkipError(errorMessage(err, 'Skip was refused.'))
    } finally {
      setBusy(false)
    }
  }

  if (queueError && !liveQueue) {
    return (
      <main>
        <p className="empty">{queueError}</p>
      </main>
    )
  }

  if (!liveQueue) {
    return (
      <main>
        <p className="empty">Loading review queue.</p>
      </main>
    )
  }

  const remaining = recommended(liveQueue.cards).filter(card =>
    flow.some(item => item.id === card.id && item.packetVersion === card.packetVersion))
  return (
    <>
      {queueError && <p role="alert">{queueError} <button onClick={() => void refreshQueue()}>Retry</button></p>}
      <QueueView
        client={client}
        answer={liveQueue}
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
          setBatchCards(recommended(liveQueue.cards))
        }}
        onOpenCard={(card) => {
          const items = needsInput(liveQueue.cards).some((item) => item.id === card.id)
            ? needsInput(liveQueue.cards)
            : recommended(liveQueue.cards)
          openFlow(items, Math.max(0, items.findIndex((item) => item.id === card.id)))
        }}
      />
      {current && !detailReady ? (
        <dialog className="reading" open aria-label="Loading card">
          <nav>
            <div className="wrap">
              <button type="button" onClick={closeDetail}>
                Queue
              </button>
              <span className="progress">
                {pos + 1} of {flow.length}
              </span>
            </div>
          </nav>
          {cardError && <p role="alert">{cardError}</p>}
        </dialog>
      ) : null}
      {detailReady && detail ? (
        <DetailView
          key={`detail-${detail.id}`}
          card={detail}
          sample={liveQueue.sample}
          actionsEnabled={actionsEnabled}
          liveActionsNotice={liveQueue.liveActionsNotice}
          position={pos + 1}
          total={flow.length}
          changedMeanwhile={changedMeanwhile}
          stagedApproval={stagedApproval}
          restore={restore}
          busy={busy}
          actionError={cardError}
          onClose={closeDetail}
          onSkip={() => setSkipOpen(true)}
          onStageApproval={() => setStagedApproval(true)}
          onApprove={() => {
            void runApprove()
          }}
          onRefreshEvidence={() => {
            if (!detailReady || !detail) return
            const operationId = intentFor(refreshIntent, [detail.id, detail.packetVersion], newOperationId)
            setBusy(true)
            setCardError(null)
            void client.refreshEvidence(detail.id, operationId).then((answer) => {
              if (currentRef.current?.id !== detail.id) return
              refreshIntent.current = null
              setDetail(answer.card)
            }).catch((err: unknown) => {
              if (currentRef.current?.id !== detail.id) return
              setCardError(errorMessage(err, 'Could not refresh evidence.'))
            }).finally(() => {
              setBusy(false)
            })
          }}
          onLeaveForEvidence={(snapshot) => {
            saveReturnState({
              cardId: detail.id,
              playback: snapshot.playback,
              chapterId: snapshot.chapterId,
              timeS: snapshot.timeS,
              playing: snapshot.playing,
              selectedIds: batchCards?.map((card) => card.id) ?? [],
              revision: detail.revision,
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
          actionsEnabled={actionsEnabled}
          liveActionsNotice={liveQueue.liveActionsNotice}
          busy={busy}
          error={batchError}
          onRemove={(id) => setBatchCards((cards) => (cards ? cards.filter((card) => card.id !== id) : cards))}
          onCancel={() => {
            if (busy) return
            setBatchCards(null)
            setReceipts(null)
            setBatchError(null)
            batchIntent.current = null
          }}
          onConfirm={() => {
            if (!batchCards.length) return
            if (!actionsEnabled) return
            if (batchCards.some((card) => !card.packetVersion)) {
              setBatchError('A selected card is missing its packet version.')
              return
            }
            const items = batchCards.map(({ id, packetVersion, destination }) => ({ id, packetVersion: packetVersion!, destination }))
            const intent = intentFor(batchIntent, [liveQueue.snapshotId, items], approvalIds)
            setBusy(true)
            setBatchError(null)
            void client.approve(
              items, liveQueue.snapshotId, intent, 'batch',
            ).then(async (nextReceipts) => {
              setReceipts(nextReceipts)
              closeDetail()
              await refreshQueue()
            }).catch(async (err: unknown) => {
              if (err instanceof SelectionChanged) {
                batchIntent.current = null
                const next = await refreshQueue()
                setBatchCards(next ? recommended(next.cards).filter(card => items.some(item => item.id === card.id)) : [])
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
