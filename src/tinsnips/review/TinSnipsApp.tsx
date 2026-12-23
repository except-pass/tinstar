import { useEffect, useMemo, useState } from 'react'
import { BatchDialog } from './BatchDialog'
import type { TinSnipsClient } from './client'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { QueueView } from './QueueView'
import { needsInput, recommended } from './queue'
import { clearReturnState, loadReturnState, saveReturnState } from './returnState'
import { SkipSheet } from './SkipSheet'
import type { CardDetail, CardReceipt, QueueAnswer, QueueCard, QueueFilter } from './types'
import './tinsnips.css'

export function TinSnipsApp({ client }: { client: TinSnipsClient }) {
  const [queue, setQueue] = useState<QueueAnswer | null>(null)
  const [error, setError] = useState<string | null>(null)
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
  const current = flow[pos] ?? null
  const liveQueue = useMemo(() => queue, [queue])

  const reloadQueue = async () => {
    const next = await client.loadQueue()
    setQueue(next)
    return next
  }

  useEffect(() => {
    void reloadQueue().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'Could not load the review queue.')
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
    setRestore({ chapterId: saved.chapterId, timeS: saved.timeS, playing: saved.playing })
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
    if (!current) {
      setDetail(null)
      return
    }
    let cancelled = false
    void client.loadCard(current.id).then((answer) => {
      if (!cancelled) setDetail(answer.card)
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load this card.')
    })
    return () => {
      cancelled = true
    }
  }, [client, current])

  const openFlow = (cards: QueueCard[], index = 0) => {
    if (cards.length === 0) return
    setFlow(cards)
    setPos(Math.min(Math.max(index, 0), cards.length - 1))
    setStagedApproval(false)
    setChangedMeanwhile(false)
  }

  const closeDetail = () => {
    setSkipOpen(false)
    setStagedApproval(false)
    setFlow([])
    setPos(0)
    setDetail(null)
  }

  const advance = () => {
    setSkipOpen(false)
    setStagedApproval(false)
    if (pos + 1 >= flow.length) {
      closeDetail()
      return
    }
    setPos(pos + 1)
  }

  if (error) {
    return (
      <main>
        <p className="empty">{error}</p>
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

  return (
    <>
      <QueueView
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
          setBatchCards(recommended(liveQueue.cards))
        }}
        onOpenCard={(card) => {
          const items = needsInput(liveQueue.cards).some((item) => item.id === card.id)
            ? needsInput(liveQueue.cards)
            : recommended(liveQueue.cards)
          openFlow(items, Math.max(0, items.findIndex((item) => item.id === card.id)))
        }}
      />
      {detail ? (
        <DetailView
          card={detail}
          sample={liveQueue.sample}
          liveActionsEnabled={liveQueue.liveActionsEnabled}
          position={pos + 1}
          total={flow.length}
          changedMeanwhile={changedMeanwhile}
          stagedApproval={stagedApproval}
          restore={restore}
          onClose={closeDetail}
          onSkip={() => setSkipOpen(true)}
          onStageApproval={() => setStagedApproval(true)}
          onApprove={() => {
            if (!liveQueue.sample && !liveQueue.liveActionsEnabled) return
            void client.approve([detail.id], liveQueue.snapshotId).then(async () => {
              await reloadQueue()
              advance()
            })
          }}
          onRefreshEvidence={() => {
            void client.refreshEvidence(detail.id).then((answer) => setDetail(answer.card))
          }}
          onLeaveForEvidence={(snapshot) => {
            saveReturnState({
              cardId: detail.id,
              chapterId: snapshot.chapterId,
              timeS: snapshot.timeS,
              playing: snapshot.playing,
              selectedIds: batchCards?.map((card) => card.id) ?? [],
              revision: detail.revision,
            })
          }}
        />
      ) : null}
      {skipOpen && detail ? (
        <SkipSheet
          cardId={detail.id}
          onCancel={() => setSkipOpen(false)}
          onLater={() => {
            void client.skip({
              cardId: detail.id,
              reviewCycleId: detail.reviewCycleId,
              packetVersion: detail.packetVersion,
              path: 'later',
              note: null,
            }).then(async () => {
              await reloadQueue()
              advance()
            })
          }}
          onNote={(path, note) => {
            void client.skip({
              cardId: detail.id,
              reviewCycleId: detail.reviewCycleId,
              packetVersion: detail.packetVersion,
              path,
              note,
            }).then(async () => {
              await reloadQueue()
              advance()
            })
          }}
        />
      ) : null}
      {batchCards ? (
        <BatchDialog
          cards={batchCards}
          receipts={receipts}
          onRemove={(id) => setBatchCards((cards) => (cards ? cards.filter((card) => card.id !== id) : cards))}
          onCancel={() => {
            setBatchCards(null)
            setReceipts(null)
          }}
          onConfirm={() => {
            if (!batchCards.length) return
            if (!liveQueue.sample && !liveQueue.liveActionsEnabled) return
            void client.approve(batchCards.map((card) => card.id), liveQueue.snapshotId).then(async (nextReceipts) => {
              setReceipts(nextReceipts)
              await reloadQueue()
            })
          }}
          onCloseReceipts={() => {
            setBatchCards(null)
            setReceipts(null)
          }}
        />
      ) : null}
    </>
  )
}
