import { useEffect, useMemo, useState } from 'react'
import { BatchDialog, type CardReceipt } from './BatchDialog'
import { DetailView, type PlaybackSnapshot } from './DetailView'
import { QueueView } from './QueueView'
import { needsInput, recommended } from './queue'
import { clearReturnState, loadReturnState, saveReturnState } from './returnState'
import { sampleCard } from './sampleDetails'
import { SAMPLE_QUEUE } from './sampleQueue'
import { SkipSheet } from './SkipSheet'
import type { CardDetail, QueueAnswer, QueueCard, QueueFilter } from './types'
import './tinsnips.css'

export function TinSnipsApp({ answer = SAMPLE_QUEUE }: { answer?: QueueAnswer }) {
  const [queue, setQueue] = useState<QueueAnswer>(answer)
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [flow, setFlow] = useState<QueueCard[]>([])
  const [pos, setPos] = useState(0)
  const [skipOpen, setSkipOpen] = useState(false)
  const [batchCards, setBatchCards] = useState<QueueCard[] | null>(null)
  const [receipts, setReceipts] = useState<CardReceipt[] | null>(null)
  const [stagedApproval, setStagedApproval] = useState(false)
  const [restore, setRestore] = useState<PlaybackSnapshot | null>(null)
  const [changedMeanwhile, setChangedMeanwhile] = useState(false)
  const current = flow[pos] ?? null
  const detail: CardDetail | null = current ? sampleCard(current.id)?.card ?? null : null
  const liveQueue = useMemo(() => queue, [queue])

  useEffect(() => {
    const saved = loadReturnState()
    if (!saved) return
    const card = queue.cards.find((item) => item.id === saved.cardId)
    const answer = sampleCard(saved.cardId)
    if (!card || !answer) return
    const items = needsInput(queue.cards).some((item) => item.id === card.id)
      ? needsInput(queue.cards)
      : recommended(queue.cards)
    setFlow(items)
    setPos(Math.max(0, items.findIndex((item) => item.id === card.id)))
    setRestore({ chapterId: saved.chapterId, timeS: saved.timeS, playing: saved.playing })
    setChangedMeanwhile(answer.card.revision !== saved.revision)
    if (saved.selectedIds.length) {
      setBatchCards(queue.cards.filter((item) => saved.selectedIds.includes(item.id)))
    }
    clearReturnState()
  }, [queue.cards])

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

  const holdCard = (id: string) => {
    setQueue((prev) => ({
      ...prev,
      cards: prev.cards.map((card) => (card.id === id ? { ...card, held: true, group: 'needs_input', batchEligible: false } : card)),
    }))
  }

  const removeCards = (ids: string[]) => {
    const gone = new Set(ids)
    setQueue((prev) => ({ ...prev, cards: prev.cards.filter((card) => !gone.has(card.id)) }))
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
            removeCards([detail.id])
            advance()
          }}
          onRefreshEvidence={() => undefined}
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
            holdCard(detail.id)
            advance()
          }}
          onNote={() => {
            holdCard(detail.id)
            advance()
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
            const nextReceipts = batchCards.map((card) => ({
              id: card.id,
              title: card.title,
              destination: card.destination,
              result: liveQueue.sample ? 'Sample approval recorded' : 'Approved',
            }))
            removeCards(batchCards.map((card) => card.id))
            setReceipts(nextReceipts)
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
