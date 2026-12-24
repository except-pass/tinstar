import { useEffect, useRef, useState } from 'react'
import { Icon } from './icons'
import { ContextAnchor } from './links'
import type { CardReceipt, TopicGroup } from './types'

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

function resultSentence(receipts: CardReceipt[]) {
  return (['accepted', 'skipped', 'failed', 'uncertain'] as const).flatMap(result => {
    const count = receipts.filter(item => item.result === result).length
    if (!count) return []
    if (result === 'skipped') return [`${count} left out`]
    return [`${count} ${result}`]
  }).join(', ') || 'No receipts received'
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
  const [confirming, setConfirming] = useState(false)
  const chosen = topic.cards.filter(card => ticked[card.id] !== false)
  const n = chosen.length
  const acceptLabel = n === topic.cards.length ? `Accept all ${n}` : `Accept ${n}`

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
        else if (confirming) setConfirming(false)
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
              <p key={item.id}>{item.id}: {item.reason ?? (item.result === 'uncertain' ? 'The result is not known yet.' : 'Left out.')}</p>
            ))}
          </>
        ) : confirming ? chosen.map(card => (
          <div key={card.id} className="topic-row">
            <span className="topic-line">{card.line}</span>
            <span className="topic-destination">{card.id} moves to {card.destination}.</span>
          </div>
        )) : topic.cards.map(card => {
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
            <p>{progress ?? (reading ? 'These cards are still being read.' : confirming ? 'Only these cards will be accepted.' : `${n} ${n === 1 ? 'card' : 'cards'} selected.`)}</p>
            {reading ? null : !actionsEnabled ? (
              <p className="notice">{liveActionsNotice ?? 'Live actions are switched off.'}</p>
            ) : confirming ? (
              <button className="btn green" type="button" onClick={onConfirm} disabled={n === 0 || busy}>
                Accept {n}
              </button>
            ) : (
              <button className="btn green" type="button" onClick={() => setConfirming(true)} disabled={n === 0 || busy}>
                {acceptLabel}
              </button>
            )}
          </>
        )}
      </footer>
    </dialog>
  )
}
