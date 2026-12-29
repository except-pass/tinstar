import { LIVE_ACTIONS_OFF_MESSAGE } from '../../shared/tinsnipsApi'
import { navigateReview } from './links'
import { SnipTime, waitingStep } from './SnipTime'
import { FeedbackContext } from './Feedback'
import { displayedVersion, Feedback } from './Feedback'
import { Fragment, useContext, useEffect, useState, type ReactNode } from 'react'
import { ProtoIcon } from './icons'
import { ignoreKeyRepeat } from './tapGuard'
import { acceptedVersionKey } from './pendingDecisions'
import { bulkGroups, cardDisplayTitle, emptyQueue, individualCards, initialQueueTab, preparingCards, readingTopics, topicVisual } from './queue'
import type { QueueAnswer, QueueCard, TopicCard, TopicGroup } from './types'

export type QueueTab = 'bulk' | 'single' | 'prep'

export interface FailedSaveNotice {
  id: string
  cardId: string
  text?: string
  onRetry?: () => void
}

interface QueueViewProps {
  answer: QueueAnswer
  tab: QueueTab | null
  onTab: (tab: QueueTab) => void
  acceptedCount: number
  sessionTotalCount?: number
  onSessionTotalChange?: (total: number) => void
  savingCount: number
  savingCardIds?: ReadonlySet<string>
  acceptedCardIds?: ReadonlySet<string>
  acceptedVersionKeys?: ReadonlySet<string>
  failedCards: FailedSaveNotice[]
  openTopic: string | null
  onToggleTopic: (name: string) => void
  topicTicks: Record<string, Record<string, boolean>>
  onToggleTick: (topicName: string, cardId: string) => void
  onAcceptTopic: (group: TopicGroup) => void
  decisionsPaused?: boolean
  onMakeSnip: (card: TopicCard, topicName: string) => void
  onRetrySnip?: (card: QueueCard) => void
  onOpenCard: (card: QueueCard) => void
  queueError?: string | null
  onRetryQueue?: () => void
  restoring?: string[]
  acceptedThisVisit?: boolean
  pendingNotice?: ReactNode
}

export function QueueView({
  answer,
  tab: chosenTab,
  onTab,
  acceptedCount,
  sessionTotalCount = 0,
  onSessionTotalChange,
  savingCount,
  savingCardIds,
  acceptedCardIds,
  acceptedVersionKeys,
  failedCards,
  openTopic,
  onToggleTopic,
  topicTicks,
  onToggleTick,
  onAcceptTopic,
  decisionsPaused = false,
  onMakeSnip,
  onRetrySnip,
  onOpenCard,
  queueError = null,
  onRetryQueue,
  restoring = [],
  acceptedThisVisit = false,
  pendingNotice = null,
}: QueueViewProps) {
  const [ratingCard, setRatingCard] = useState<string>()
  const bulkList = bulkGroups(answer)
  const bulkCount = bulkList.reduce((sum, group) => sum + group.cards.length, 0)
  const individualList = individualCards(answer)
  const preparingList = preparingCards(answer)
  // A remake can outlast approval. Show its progress without counting the card again.
  const progress = [
    ...preparingList.map(card => ({ ...card, key: card.id, title: cardDisplayTitle(card),
      snipStep: answer.manualSnips ? card.snipStep ?? waitingStep : undefined })),
    ...(answer.pendingRemakes ?? []).map(row => ({ ...row, snipStep: row.snipStep ?? waitingStep, key: 'remake:' + row.requestId, title: 'Remake Snip' })),
  ]
  const tab = chosenTab ?? initialQueueTab(answer) ?? 'bulk'
  const details = progress.filter(row => row.snipStep || row.snipReadyAt)
  const savingSet = savingCardIds ?? new Set<string>()
  const acceptedIdSet = acceptedCardIds ?? new Set<string>()
  const acceptedVerSet = acceptedVersionKeys ?? new Set<string>()
  const isAlreadyAccepted = (id: string, cycle?: string | null, pv?: string | null) =>
    (Boolean(cycle || pv) && acceptedVerSet.has(acceptedVersionKey(id, cycle, pv))) || (!cycle && !pv && acceptedIdSet.has(id))
  const visibleIds = new Set<string>()
  for (const group of bulkList) {
    for (const card of group.cards) {
      if (!savingSet.has(card.id) && !isAlreadyAccepted(card.id, card.reviewCycleId, card.packetVersion)) {
        visibleIds.add(card.id)
      }
    }
  }
  for (const card of individualList) {
    if (!savingSet.has(card.id) && !isAlreadyAccepted(card.id, card.reviewCycleId, card.packetVersion)) {
      visibleIds.add(card.id)
    }
  }
  for (const card of preparingList) {
    if (!savingSet.has(card.id) && !isAlreadyAccepted(card.id, card.reviewCycleId, card.packetVersion)) {
      visibleIds.add(card.id)
    }
  }
  const allShownIds = new Set([
    ...bulkList.flatMap(group => group.cards.map(card => card.id)),
    ...individualList.map(card => card.id),
    ...preparingList.map(card => card.id),
  ])
  const uncountedFailed = new Set(
    failedCards
      .filter(item => item.onRetry && !allShownIds.has(item.cardId) && !savingSet.has(item.cardId) && !acceptedIdSet.has(item.cardId))
      .map(item => item.cardId),
  ).size
  const liveTotalCount = acceptedCount + savingCount + uncountedFailed + visibleIds.size
  const totalCount = Math.max(liveTotalCount, sessionTotalCount)
  useEffect(() => {
    if (onSessionTotalChange && liveTotalCount > sessionTotalCount) {
      onSessionTotalChange(liveTotalCount)
    }
  }, [liveTotalCount, sessionTotalCount, onSessionTotalChange])
  const notice = answer.liveActionsNotice ?? LIVE_ACTIONS_OFF_MESSAGE
  const liveOff = !answer.sample && !answer.liveActionsEnabled
    && (bulkCount > 0 || individualList.length > 0 || notice !== LIVE_ACTIONS_OFF_MESSAGE)

  const emptyMessage = tab === 'prep'
    ? 'No Snips in progress'
    : tab === 'bulk'
      ? (emptyQueue(answer) && readingTopics(answer) ? 'Reading the review queue'
        : acceptedThisVisit ? 'Bulk review complete' : 'Nothing to accept right now')
      : 'No individual reviews waiting'
  const emptyTarget: QueueTab = tab !== 'single' && individualList.length > 0 ? 'single' : 'bulk'
  const emptyActionLabel = tab !== 'single' && individualList.length > 0 ? 'Review individual cards' : 'Back to bulk'
  const showEmptyAction = tab !== 'bulk' || individualList.length > 0

  const feedbackQueue = useContext(FeedbackContext)
  return (
    <main>
      <header>
        <div className="logo flex">
          <ProtoIcon id="logo" />
          TinSnips
        </div>
        <a onClick={navigateReview} className="mint quality-link" href={answer.sample ? '?scope=isolated&quality' : '?quality'}>Snip quality</a>
      </header>
      <h1>Review queue</h1>
      <p className="dim" id="summary">
        {acceptedCount} of {totalCount} accepted · {savingCount} saving
      </p>
      <nav aria-label="Review queue">
        <button type="button" onKeyDown={ignoreKeyRepeat} className={tab === 'bulk' ? 'on' : undefined} onClick={() => onTab('bulk')}>
          Bulk <span className="count">{bulkCount}</span>
        </button>
        <button type="button" onKeyDown={ignoreKeyRepeat} className={tab === 'single' ? 'on' : undefined} onClick={() => onTab('single')}>
          Individual <span className="count">{individualList.length}</span>
        </button>
        <button type="button" onKeyDown={ignoreKeyRepeat} className={tab === 'prep' ? 'on' : undefined} onClick={() => onTab('prep')}>
          Preparing <span className="count">{progress.length}</span>
        </button>
      </nav>
      <div id="notice" aria-live="polite">
        {pendingNotice}
        {failedCards.map(item => (
          <div className="flex notice warn" key={item.id}>
            <span className="grow">{item.text ?? `${item.cardId} didn’t save`}</span>
            {item.onRetry ? <button type="button" onKeyDown={ignoreKeyRepeat} disabled={decisionsPaused} onClick={item.onRetry}>Retry</button> : null}
          </div>
        ))}
        {queueError ? (
          <div className="flex notice warn">
            <span className="grow">{queueError}</span>
            {onRetryQueue ? <button type="button" onKeyDown={ignoreKeyRepeat} onClick={onRetryQueue}>Retry</button> : null}
          </div>
        ) : null}
        {liveOff ? (
          <div className="notice flex">
            <span className="grow">{notice}</span>
          </div>
        ) : null}
        {tab !== 'prep' && progress.length > 0 ? (
          <div className="notice flex">
            <span className="grow">
              Making {progress.length} {progress.length === 1 ? 'Snip' : 'Snips'}
              {details.length > 0 ? <>: {details.map((row, i) => (
                <Fragment key={row.key}>
                  {progress.length > 1 && `${i ? ' ' : ''}${row.id} · `}
                  <SnipTime step={row.snipStep} readyAt={row.snipReadyAt} />
                </Fragment>
              ))}</> : '…'}
            </span>
            <button type="button" onKeyDown={ignoreKeyRepeat} onClick={() => onTab('prep')}>View</button>
          </div>
        ) : null}
      </div>
      <section id="list">
        {tab === 'bulk' && bulkList.length > 0 ? (
          <>
            <div className="flex sub">
              <span className="mint flex"><ProtoIcon id="shield" /></span>
              Inspector recommends {bulkCount} for bulk approval.
            </div>
            {bulkList.map(group => {
              const isOpen = openTopic === group.name
              const { icon, color } = topicVisual(group.name)
              const ticks = topicTicks[group.name] ?? {}
              const tickedCount = group.cards.filter(card => ticks[card.id] !== false).length
              const canAccept = Boolean(
                tickedCount > 0 &&
                !decisionsPaused &&
                (answer.sample || (answer.liveActionsEnabled && group.cards.every(card => ticks[card.id] === false || card.liveActionAllowed))),
              )
              return (
                <article key={group.name}>
                  <button
                    type="button"
                    className="top"
                    onKeyDown={ignoreKeyRepeat}
                    aria-expanded={isOpen}
                    onClick={event => {
                      if (event.detail) event.currentTarget.blur()
                      onToggleTopic(group.name)
                    }}
                  >
                    <span className="tile" style={{ color }}><ProtoIcon id={icon} /></span>
                    <span className="grow">{group.name}</span>
                    <small>{group.cards.length} {group.cards.length === 1 ? 'card' : 'cards'}</small>
                    <ProtoIcon id={isOpen ? 'up' : 'down'} />
                  </button>
                  {isOpen ? (
                    <>
                      {group.cards.map(card => {
                        const ticked = ticks[card.id] !== false
                        const ratingOpen = ratingCard === card.id
                        return (
                          <div className="row" key={card.id}>
                            <button
                              type="button"
                              className="check"
                              role="checkbox"
                              aria-label={card.line}
                              aria-checked={ticked}
                              onClick={() => onToggleTick(group.name, card.id)}
                            >
                              <span className={ticked ? 'box yes' : 'box'}>
                                {ticked ? <ProtoIcon id="check" /> : null}
                              </span>
                            </button>
                            <div className="grow">
                              <div className="title">{card.line}</div>
                              <div className="meta">{card.id}
                                {feedbackQueue && <button type="button" className="rate-summary" aria-expanded={ratingOpen}
                                  aria-label={'Rate summary ' + card.id} onClick={() => setRatingCard(ratingOpen ? undefined : card.id)}>
                                  {ratingOpen ? 'Hide rating' : 'Rate'}
                                </button>}
                              </div>
                            </div>
                            {answer.sample || (answer.liveActionsEnabled && card.liveActionAllowed) ? (
                              <button
                                type="button"
                                className="snip"
                                disabled={decisionsPaused}
                                onKeyDown={ignoreKeyRepeat}
                                onClick={() => onMakeSnip(card, group.name)}
                              >
                                <ProtoIcon id="film" />
                                Make Snip
                              </button>
                            ) : null}
                            {ratingOpen && <Feedback subject={{ type: 'summary', version: displayedVersion(card, card.line) }} />}
                          </div>
                        )
                      })}
                      <Feedback subject={{
                        type: 'group', topic: group.name, members: group.cards.map(card => displayedVersion(card, card.line)),
                      }} />
                      <div className="base">
                        <small>{tickedCount} of {group.cards.length} selected</small>
                        <button
                          type="button"
                          className="primary"
                          disabled={!canAccept}
                          onKeyDown={ignoreKeyRepeat}
                          onClick={() => onAcceptTopic(group)}
                        >
                          Accept {tickedCount} {tickedCount === 1 ? 'card' : 'cards'}
                        </button>
                      </div>
                      {tickedCount < group.cards.length ? (
                        <p className="base dim">Unchecked cards move to Individual when you accept.</p>
                      ) : null}
                    </>
                  ) : null}
                </article>
              )
            })}
          </>
        ) : tab === 'single' && individualList.length > 0 ? (
          individualList.map(card => {
            const title = cardDisplayTitle(card)
            const hasClip = Boolean(card.hasClip || card.snipState === 'ready')
            const busy = Boolean(card.skipId && restoring.includes(card.skipId))
            const fallbackRetryBar = Boolean(card.snipState === 'fallback' && card.fallbackLine && onRetrySnip)
            return (
              <article key={card.id}>
                <button type="button" onKeyDown={ignoreKeyRepeat} className="top" disabled={busy || (decisionsPaused && card.group === 'skipped')} onClick={() => onOpenCard(card)}>
                  <span className="tile" style={{ color: 'var(--m)' }}>
                    <ProtoIcon id={hasClip ? 'play' : 'check'} />
                  </span>
                  <span className="grow">
                    {title}
                    {card.hasRemarks && <><br /><small>Additional remarks</small></>}
                    {card.ownerReserved && card.ownerQuestion && <><br /><small>{card.ownerQuestion}</small></>}
                    {card.fallbackLine && !fallbackRetryBar ? (
                      <>
                        <br />
                        <small>{card.fallbackLine}</small>
                      </>
                    ) : null}
                    {card.shortReading ? (
                      <>
                        <br />
                        <small>checked on the short reading</small>
                      </>
                    ) : null}
                    <br />
                    <small>{card.id} · {hasClip ? 'Narrated Snip' : 'Written review'}</small>
                  </span>
                </button>
                {fallbackRetryBar ? (
                  <div className="base retry-bar">
                    <small>{card.fallbackLine}</small>
                    <button type="button" onKeyDown={ignoreKeyRepeat} className="retry" disabled={decisionsPaused} onClick={() => onRetrySnip!(card)}>
                      Retry
                    </button>
                  </div>
                ) : null}
              </article>
            )
          })
        ) : tab === 'prep' && progress.length > 0 ? (
          progress.map(card => (
            <article key={card.key}>
              <button type="button" className={card.snipReadyAt || card.snipStep ? 'top manual-snip' : 'top'} disabled>
                <span className="tile" style={{ color: 'var(--m)' }}>
                  <ProtoIcon id="play" />
                </span>
                <span className="grow">
                  {card.title}
                  <br />
                  <small>{card.id} · {card.snipReadyAt || card.snipStep
                    ? <SnipTime readyAt={card.snipReadyAt} step={card.snipStep} /> : 'Preparing…'}</small>
                </span>
              </button>
            </article>
          ))
        ) : (
          <article className="empty">
            {emptyMessage}
            {showEmptyAction ? (
              <>
                <br />
                <button type="button" onKeyDown={ignoreKeyRepeat} className="mint" onClick={() => onTab(emptyTarget)}>
                  {emptyActionLabel}
                </button>
              </>
            ) : null}
          </article>
        )}
      </section>
    </main>
  )
}
