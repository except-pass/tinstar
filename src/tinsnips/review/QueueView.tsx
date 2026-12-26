import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { BrandMark, Icon } from './icons'
import { needsInput, recommended, visibleCards } from './queue'
import { CardThumb } from './thumb'
import { progressSentence, readingSentence, ResultLines } from './TopicDialog'
import type { TopicRun } from './topicRuns'
import type { QueueAnswer, QueueCard, QueueFilter, TopicGroup } from './types'

interface QueueViewProps {
  selectedCount: number
  onResetSelection: () => void
  onRestore?: (cardId: string, skipId: string) => void
  /** The skips that are being taken back now. */
  restoring?: string[]
  answer: QueueAnswer
  filter: QueueFilter
  searchOpen: boolean
  search: string
  onFilter: (filter: QueueFilter) => void
  onToggleSearch: () => void
  onSearch: (value: string) => void
  onReview: () => void
  onApproveBatch: () => void
  onOpenCard: (card: QueueCard) => void
  onLookTopic?: (topic: TopicGroup) => void
  /** Acceptances of whole topics, under way or just finished. */
  topicRuns?: TopicRun[]
  onCloseRun?: (id: string) => void
  pendingBanner?: ReactNode
  hasPending?: boolean
}

function ageLabel(ageMs?: number): string | null {
  if (ageMs == null || ageMs < 1000) return null
  const seconds = Math.round(ageMs / 1000)
  if (seconds < 60) return `Updated ${seconds} seconds ago`
  const minutes = Math.round(seconds / 60)
  return `Updated ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
}

export function QueueView({
  answer,
  selectedCount,
  onResetSelection,
  onRestore,
  restoring = [],
  filter,
  searchOpen,
  search,
  onFilter,
  onToggleSearch,
  onSearch,
  onReview,
  onApproveBatch,
  onOpenCard,
  onLookTopic,
  topicRuns = [],
  onCloseRun,
  pendingBanner = null,
  hasPending = false,
}: QueueViewProps) {
  const counts = answer.counts
  const needs = needsInput(answer.cards)
  const rec = recommended(answer.cards)
  const [preparedOpen, setPreparedOpen] = useState(false)
  const searchField = useRef<HTMLInputElement>(null)
  useEffect(() => { if (searchOpen) searchField.current?.focus() }, [searchOpen])
  const term = search.trim()
  const ready = visibleCards(answer, filter, search)
  const prepared = answer.cards.filter((card) => card.group === 'gathering' && !card.topic && !ready.includes(card)
    && [card.id, card.area, card.title, card.preparedTitle].join(' ').toLowerCase().includes(term.toLowerCase()))
  const skipped = filter === 'all' ? answer.cards.filter(card => card.group === 'skipped'
    && [card.id, card.area, card.title, card.preparedTitle].join(' ').toLowerCase().includes(term.toLowerCase())) : []
  const visible = filter === 'all' && preparedOpen ? [...ready, ...prepared] : ready
  const showGathering = filter === 'all' && prepared.length > 0
  const readyCount = needs.length + rec.length
  const age = ageLabel(answer.ageMs)
  // Finished cards that could not be read yet. The server goes on trying.
  const later = (answer.topicUnread ?? []).length
  const inTopics = (answer.topics ?? []).length > 0
  const emptyText = term ? inTopics ? 'No matching single card. Search does not look inside the topics.' : 'No matching cards.'
    : (answer.takenOut ?? []).length || (inTopics && readyCount > 0) ? null
    : inTopics ? 'No single cards. The finished cards are in the topics above.'
    : 'No cards left in this view.'

  return (
    <main>
      <header>
        <div className="brand">
          <BrandMark />
          TinSnips
        </div>
        <div className="actions" />
      </header>
      <section className="summary" aria-label="Review options">
        <div className="line">
          <div className="count">
            <span className="num gold">{counts.needs}</span>
            {counts.needs === 1 ? 'Needs' : 'Need'} your input
          </div>
          {counts.needs > 0 ? (
            <button className="btn yellow" type="button" onClick={onReview}>
              <Icon id="play" size={17} />
              Review
            </button>
          ) : null}
        </div>
        <div className="line">
          <div className="count">
            <span className="num mint">{rec.length}</span>
            Recommended for approval
          </div>
          <div className="actions">
            {(answer.sample || answer.liveActionsEnabled) && rec.length > 0 ? (
              <button className="btn green" type="button" onClick={onApproveBatch} disabled={selectedCount === 0}>
                <Icon id="yes" size={17} />
                Approve {selectedCount}
              </button>
            ) : null}
            {!answer.sample && !answer.liveActionsEnabled && readyCount > 0 ? (
              <span className="notice">{answer.liveActionsNotice ?? 'Live actions are switched off.'}</span>
            ) : null}
          </div>
        </div>
      </section>
      {pendingBanner}
      {topicRuns.map(run => (
        <section className="topic-run" key={run.id} aria-label={`Accepting ${run.topic}`}>
          <strong>{run.topic}</strong>
          {run.receipts ? <ResultLines receipts={run.receipts} />
            : run.error ? <p role="alert">{run.error}</p>
            : <p role="status">{run.progress.lost ? progressSentence(run.progress) : `Accepting: ${run.progress.done} of ${run.progress.total} done`}</p>}
          {run.receipts || run.error ? <button className="btn" type="button" onClick={() => onCloseRun?.(run.id)}>Close</button> : null}
        </section>
      ))}
      {answer.topicsReading ? (
        <p className="notice" role="status">Reading the finished cards: {answer.topicsReading.done} of {answer.topicsReading.total}</p>
      ) : null}
      {(answer.topics ?? []).length > 0 ? (
        <section className="topic-list" aria-label="Finished cards">
          {(answer.topics ?? []).map(topic => (
            <div className="line" key={topic.name}>
              <div className="count">
                <span className="num mint">{topic.cards.length}</span>
                <span>
                  {topic.name}
                  {topic.reading ? <small className="topic-reading" role="status">{readingSentence(topic.reading)}</small> : null}
                </span>
              </div>
              {topic.cards.length ? <button className="btn" type="button" onClick={() => onLookTopic?.(topic)}>Look</button> : null}
            </div>
          ))}
        </section>
      ) : null}
      {later ? <p className="notice" role="status">{later === 1 ? '1 card follows later.' : `${later} cards follow later.`}</p> : null}
      {(answer.takenOut ?? []).length > 0 ? (
        <section className="taken-out" aria-label="Taken out of a topic">
          <h2>Taken out of a topic</h2>
          {(answer.takenOut ?? []).map(card => (
            <button key={card.id} className="row" type="button" onClick={() => onOpenCard(card)}>
              {card.poster ? <CardThumb card={card} sample={answer.sample} /> : null}
              <span>
                <span className="meta">
                  <span className="card-key gold">{card.id}</span>
                  {card.area && card.area !== 'Not recorded' && <span className="area">· {card.area}</span>}
                </span>
                <h3>{card.title}</h3>
              </span>
            </button>
          ))}
        </section>
      ) : null}
      {readyCount === 0 && !topicRuns.length && !hasPending && !(answer.takenOut ?? []).length && (answer.topics ?? []).length === 0 && !answer.topicsReading && !(answer.topicUnread ?? []).length ? <p className="empty">Nothing needs you right now.</p> : null}
      {(answer.sample || answer.liveActionsEnabled) && selectedCount < rec.length && <button className="mint" type="button" onClick={onResetSelection}>
        Select all {rec.length} recommended cards
      </button>}
      <div className="headline">
        <h1>Review queue</h1>
        <button className="icon" type="button" aria-label="Search cards" onClick={onToggleSearch}>
          <Icon id={searchOpen ? 'close' : 'search'} />
        </button>
      </div>
      {age && <p className="notice">{age}</p>}
      <div className="searchbox" hidden={!searchOpen}>
        <input
          ref={searchField}
          type="search"
          placeholder="Search by title or card ID"
          aria-label="Search by title or card ID"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
      </div>
      <div className="filters" aria-label="Filter cards">
        {(
          [
            ['all', 'All'],
            ['needs', 'Needs input'],
            ['recommended', 'Recommended'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            className={`group ${filter === key ? 'on' : ''}`}
            type="button"
            aria-pressed={filter === key}
            onClick={() => onFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>
      {answer.coverageReason && <p className="notice">Incomplete queue · {answer.coverageReason}</p>}
      <section aria-label="Review cards">
        {showGathering && (
          <button className="foot prepared" type="button" aria-expanded={preparedOpen} onClick={() => setPreparedOpen(!preparedOpen)}>
            <Icon id="clock" size={17} />
            <span>{readyCount} ready for you, {prepared.length} being prepared</span>
            <strong>{preparedOpen ? 'Hide list' : 'Show list'}</strong>
          </button>
        )}
        {visible.length === 0 ? (
          showGathering || skipped.length ? null : emptyText && <p className="empty">{emptyText}</p>
        ) : (
          visible.map((card) => {
            const ask = needs.includes(card)
            const gathering = card.group === 'gathering'
            const tone = gathering ? 'dim' : ask ? 'gold' : 'mint'
            return (
              <button key={card.id} className="row" type="button" onClick={() => onOpenCard(card)}>
                {gathering ? null : <CardThumb card={card} sample={answer.sample} />}
                <span>
                  <span className="meta">
                    <span className={`card-key ${tone}`}>{card.id}</span>
                    {!gathering && card.area && card.area !== 'Not recorded' && <span className="area">· {card.area}</span>}
                    {!gathering && (card.evidenceRequested ? ' · Evidence requested' : card.held ? ' · Held' : '')}
                  </span>
                  <h3>{card.preparedTitle ?? card.title}</h3>
                </span>
                <span className={`status ${tone}`}>
                  <Icon id={gathering ? 'clock' : ask ? 'ask' : 'yes'} size={16} />
                  {gathering ? 'Being prepared' : ask ? 'Needs input' : 'Recommended'}
                </span>
              </button>
            )
          })
        )}
        {skipped.map(card => (
          <div key={card.id} className="row">
            <span className="card-key dim">{card.id}</span>
            <span><span className="meta">Skipped for now</span><h3>{card.preparedTitle ?? card.title}</h3></span>
            <button className="btn" type="button" disabled={!card.skipId || !onRestore || restoring.includes(card.skipId) ||
              (!answer.sample && (!answer.liveActionsEnabled || !card.liveActionAllowed))}
              onClick={() => onRestore?.(card.id, card.skipId!)}>{card.skipId && restoring.includes(card.skipId) ? 'One moment' : 'Show it again'}</button>
          </div>
        ))}
      </section>
    </main>
  )
}
