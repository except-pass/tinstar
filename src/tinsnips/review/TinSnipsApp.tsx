import { useMemo, useState } from 'react'
import { DetailView } from './DetailView'
import { QueueView } from './QueueView'
import { needsInput, recommended } from './queue'
import { sampleCard } from './sampleDetails'
import { SAMPLE_QUEUE } from './sampleQueue'
import type { CardDetail, QueueAnswer, QueueCard, QueueFilter } from './types'
import './tinsnips.css'

export function TinSnipsApp({ answer = SAMPLE_QUEUE }: { answer?: QueueAnswer }) {
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [flow, setFlow] = useState<QueueCard[]>([])
  const [pos, setPos] = useState(0)
  const queue = useMemo(() => answer, [answer])
  const current = flow[pos] ?? null
  const detail: CardDetail | null = current ? sampleCard(current.id)?.card ?? null : null

  const openFlow = (cards: QueueCard[], index = 0) => {
    if (cards.length === 0) return
    setFlow(cards)
    setPos(Math.min(Math.max(index, 0), cards.length - 1))
  }

  return (
    <>
      <QueueView
        answer={queue}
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
        onReview={() => openFlow(needsInput(queue.cards))}
        onSpotCheck={() => openFlow(recommended(queue.cards))}
        onApproveBatch={() => {
          // Batch confirmation lands in a later commit. This button never approves.
        }}
        onOpenCard={(card) => {
          const items = needsInput(queue.cards).some((item) => item.id === card.id)
            ? needsInput(queue.cards)
            : recommended(queue.cards)
          openFlow(items, Math.max(0, items.findIndex((item) => item.id === card.id)))
        }}
      />
      {detail ? (
        <DetailView
          card={detail}
          sample={queue.sample}
          liveActionsEnabled={queue.liveActionsEnabled}
          position={pos + 1}
          total={flow.length}
          changedMeanwhile={false}
          onClose={() => {
            setFlow([])
            setPos(0)
          }}
          onSkip={() => undefined}
          onApprove={() => undefined}
          onRefreshEvidence={() => undefined}
        />
      ) : null}
    </>
  )
}
