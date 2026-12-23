import { BrandMark, Icon } from './icons'
import { needsInput, recommended, visibleCards } from './queue'
import { CardThumb } from './thumb'
import type { QueueAnswer, QueueCard, QueueFilter } from './types'

interface QueueViewProps {
  selectedCount: number
  onResetSelection: () => void
  answer: QueueAnswer
  filter: QueueFilter
  searchOpen: boolean
  search: string
  onFilter: (filter: QueueFilter) => void
  onToggleSearch: () => void
  onSearch: (value: string) => void
  onReview: () => void
  onSpotCheck: () => void
  onApproveBatch: () => void
  onOpenCard: (card: QueueCard) => void
}

export function QueueView({
  answer,
  selectedCount,
  onResetSelection,
  filter,
  searchOpen,
  search,
  onFilter,
  onToggleSearch,
  onSearch,
  onReview,
  onSpotCheck,
  onApproveBatch,
  onOpenCard,
}: QueueViewProps) {
  const counts = answer.counts
  const needs = needsInput(answer.cards)
  const rec = recommended(answer.cards)
  const visible = visibleCards(answer, filter, search)
  const term = search.trim()
  const showGathering = filter === 'all' && !term && counts.gathering > 0

  return (
    <main>
      <header>
        <div className="brand">
          <BrandMark />
          TinSnips
        </div>
        <div className="actions">
          {!answer.sample && !answer.liveActionsEnabled && <span className="tag">Live actions off</span>}
        </div>
      </header>
      <section className="summary" aria-label="Review options">
        <div className="line">
          <div className="count">
            <span className="num gold">{counts.needs}</span>
            {counts.needs === 1 ? 'Needs' : 'Need'} your input
          </div>
          <button className="btn yellow" type="button" onClick={onReview} disabled={counts.needs === 0}>
            <Icon id="play" size={17} />
            Review
          </button>
        </div>
        <div className="line">
          <div className="count">
            <span className="num mint">{rec.length}</span>
            Recommended for approval
          </div>
          <div className="actions">
            <button className="btn" type="button" onClick={onSpotCheck} disabled={rec.length === 0}>
              <Icon id="play" size={17} />
              Spot-check
            </button>
            <button className="btn green" type="button" onClick={onApproveBatch} disabled={selectedCount === 0}>
              <Icon id="yes" size={17} />
              Approve {selectedCount}
            </button>
          </div>
        </div>
      </section>
      {selectedCount < rec.length && <button className="mint" type="button" onClick={onResetSelection}>
        Select all {rec.length} recommended cards
      </button>}
      <div className="headline">
        <h1>Review queue</h1>
        <button className="icon" type="button" aria-label="Search cards" onClick={onToggleSearch}>
          <Icon id={searchOpen ? 'close' : 'search'} />
        </button>
      </div>
      <div className="searchbox" hidden={!searchOpen}>
        <input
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
        {visible.length === 0 ? (
          <p className="empty">{term ? 'No matching cards.' : 'No cards left in this view.'}</p>
        ) : (
          visible.map((card) => {
            const ask = needs.includes(card)
            const gathering = card.group === 'gathering'
            const tone = gathering ? 'dim' : ask ? 'gold' : 'mint'
            return (
              <button key={card.id} className="row" type="button" onClick={() => onOpenCard(card)}>
                <CardThumb card={card} sample={answer.sample} />
                <span>
                  <span className="meta">
                    <span className={`card-key ${tone}`}>{card.id}</span>
                    {card.area && card.area !== 'Not recorded' && <span className="area">· {card.area}</span>}
                    {card.evidenceRequested ? ' · Evidence requested' : card.held ? ' · Held' : ''}
                  </span>
                  <h3>{card.title}</h3>
                </span>
                <span className={`status ${tone}`}>
                  <Icon id={gathering ? 'clock' : ask ? 'ask' : 'yes'} size={16} />
                  {gathering ? 'Still gathering evidence' : ask ? 'Needs input' : 'Recommended'}
                </span>
              </button>
            )
          })
        )}
      </section>
      <div>
        {showGathering ? (
          <div className="foot">
            <Icon id="clock" size={17} />
            {counts.gathering} {counts.gathering === 1 ? 'card' : 'cards'} still gathering evidence
          </div>
        ) : null}
      </div>
    </main>
  )
}
