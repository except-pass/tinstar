import { useMemo, useState } from 'react'
import { QueueView } from './QueueView'
import { needsInput, recommended } from './queue'
import { SAMPLE_QUEUE } from './sampleQueue'
import type { QueueAnswer, QueueCard, QueueFilter } from './types'
import './tinsnips.css'

export function TinSnipsApp({ answer = SAMPLE_QUEUE }: { answer?: QueueAnswer }) {
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const queue = useMemo(() => answer, [answer])

  const openFlow = (cards: QueueCard[], index = 0) => {
    void cards
    void index
    // Detail view lands in the next commit.
  }

  return (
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
        const items = needsInput(queue.cards).includes(card)
          ? needsInput(queue.cards)
          : recommended(queue.cards)
        openFlow(items, Math.max(0, items.indexOf(card)))
      }}
    />
  )
}
