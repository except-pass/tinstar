import { useEffect, useRef } from 'react'
import { Icon } from './icons'
import { ContextAnchor } from './links'
import type { CardReceipt, TopicCard, TopicGroup } from './types'

interface TopicDialogProps {
  topic: TopicGroup
  ticked: Record<string, boolean>
  receipts: CardReceipt[] | null
  progress: string | null
  actionsEnabled: boolean
  reading: boolean
  liveActionsNotice: string | null
  busy: boolean
  error: string | null
  onToggle: (id: string) => void
  onCancel: () => void
  onConfirm: () => void
  onCloseReceipts: () => void
}

function destinationSentence(cards: TopicCard[]) {
  const done = cards.filter(card => card.destination === 'Done').length
  const waiting = cards.filter(card => card.destination === 'Waiting for Prod Release').length
  if (done && waiting) {
    return `${done} ${done === 1 ? 'card moves' : 'cards move'} to Done. ${waiting} ${waiting === 1 ? 'card moves' : 'cards move'} to Waiting for Prod Release.`
  }
  if (waiting) return `${waiting} ${waiting === 1 ? 'card moves' : 'cards move'} to Waiting for Prod Release.`
  return `${done} ${done === 1 ? 'card moves' : 'cards move'} to Done.`
}

function resultSentence(receipts: CardReceipt[]) {
  const accepted = receipts.filter(item => item.result === 'accepted').length
  const left = receipts.length - accepted
  return left ? `${accepted} accepted, ${left} left out` : `${accepted} accepted`
}

export function TopicDialog({
  topic,
  ticked,
  receipts,
  progress,
  actionsEnabled,
  reading,
  liveActionsNotice,
  busy,
  error,
  onToggle,
  onCancel,
  onConfirm,
  onCloseReceipts,
}: TopicDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const chosen = topic.cards.filter(card => ticked[card.id] !== false)
  const n = chosen.length

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
  }, [])

  return (
    <dialog
      className="topic"
      ref={dialogRef}
      aria-labelledby="topic-title"
      onCancel={(event) => {
        event.preventDefault()
        if (busy) return
        if (receipts) onCloseReceipts()
        else onCancel()
      }}
    >
      <div className="topic-body">
        <div className="space">
          <h2 id="topic-title">{topic.name}</h2>
          <button className="icon" type="button" aria-label="Close" onClick={receipts ? onCloseReceipts : onCancel} disabled={busy && !receipts}>
            <Icon id="close" />
          </button>
        </div>
        {receipts ? (
          <>
            <p role="status">{resultSentence(receipts)}</p>
            {receipts.filter(item => item.result !== 'accepted').map(item => (
              <p key={item.id}>{item.id}: {item.reason ?? 'Left out.'}</p>
            ))}
          </>
        ) : topic.cards.map(card => {
          const on = ticked[card.id] !== false
          const stopTick = (event: { stopPropagation: () => void }) => { event.stopPropagation() }
          return (
            <div key={card.id} className="topic-row">
              <div
                className="topic-tick"
                role="checkbox"
                aria-checked={on}
                aria-label={`${card.id} ${card.line}`}
                tabIndex={0}
                onClick={() => { if (!busy) onToggle(card.id) }}
                onKeyDown={(event) => {
                  if (event.key === ' ' || event.key === 'Enter') {
                    event.preventDefault()
                    if (!busy) onToggle(card.id)
                  }
                }}
              >
                <input type="checkbox" checked={on} readOnly tabIndex={-1} aria-hidden="true" />
                <span className="topic-line">{card.line}</span>
              </div>
              <span
                className="topic-card-link"
                onClick={stopTick}
                onKeyDown={(event) => {
                  if (event.key === ' ' || event.key === 'Enter') stopTick(event)
                }}
              >
                <ContextAnchor link={{ label: card.id, url: card.cardUrl, unavailableReason: null }} />
              </span>
            </div>
          )
        })}
        {error ? <p className="action-error">{error}</p> : null}
      </div>
      <footer className="topic-foot">
        {receipts ? (
          <button className="btn green" type="button" onClick={onCloseReceipts}>Close</button>
        ) : (
          <>
            <p>{progress ?? (reading ? 'These cards are still being read.' : destinationSentence(chosen))}</p>
            {reading ? null : !actionsEnabled ? (
              <p className="notice">{liveActionsNotice ?? 'Live actions are switched off.'}</p>
            ) : (
              <button className="btn green" type="button" onClick={onConfirm} disabled={n === 0 || busy}>
                Accept {n}
              </button>
            )}
          </>
        )}
      </footer>
    </dialog>
  )
}
