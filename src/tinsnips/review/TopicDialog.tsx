import { useEffect, useRef, useState } from 'react'
import { Icon } from './icons'
import { ContextAnchor } from './links'
import { useTapGuard } from './tapGuard'
import type { ApproveProgress } from './client'
import type { CardReceipt, TopicGroup } from './types'

interface TopicDialogProps {
  topic: TopicGroup
  ticked: Record<string, boolean>
  receipts: CardReceipt[] | null
  /** Set while these cards are being accepted. */
  progress: ApproveProgress | null
  actionsEnabled: boolean
  /** The ticked cards that may not be accepted here. */
  blocked: string[]
  /** Set while cards of this topic are still to be read. It cannot be accepted before that. */
  reading: TopicGroup['reading']
  liveActionsNotice: string | null
  error: string | null
  onToggle: (id: string) => void
  onCancel: () => void
  onConfirm: () => void
  /** Takes the cards without a tick out of the topic. Nothing is accepted. */
  onTakeOut: () => void
  onCloseReceipts: () => void
}

export const readingSentence = ({ left, total }: NonNullable<TopicGroup['reading']>) => `Still reading ${left} of ${total}`

export const progressSentence = ({ done, total, lost }: ApproveProgress) =>
  lost ? 'No connection. Still checking what was done.' : `${done} of ${total} done.`

export function ResultLines({ receipts }: { receipts: CardReceipt[] }) {
  return <>
    <p role="status">{resultSentence(receipts)}</p>
    {receipts.filter(item => item.result !== 'accepted').map(item => (
      <p key={item.id}>{item.id}: {item.reason ?? (item.result === 'uncertain' ? 'The result is not known yet.' : 'Left out.')}</p>
    ))}
  </>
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
  blocked,
  reading,
  liveActionsNotice,
  error,
  onToggle,
  onCancel,
  onConfirm,
  onTakeOut,
  onCloseReceipts,
}: TopicDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [confirming, setConfirming] = useState(false)
  const confirmTap = useTapGuard()
  const acceptTap = useTapGuard()
  const chosen = topic.cards.filter(card => ticked[card.id] !== false)
  const n = chosen.length
  const unticked = topic.cards.length - n
  const confirmLabel = `Accept ${n} ${n === 1 ? 'card' : 'cards'}`
  const acceptLabel = n > 1 && n === topic.cards.length ? `Accept all ${n} cards` : confirmLabel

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
        if (receipts) onCloseReceipts()
        else if (confirming && !progress) setConfirming(false)
        else onCancel()
      }}
    >
      <div className="topic-body">
        <div className="space">
          <h2 id="topic-title">{topic.name}</h2>
          <button className="icon" type="button" aria-label="Close" onClick={receipts ? onCloseReceipts : onCancel}>
            <Icon id="close" />
          </button>
        </div>
        {receipts ? (
          <ResultLines receipts={receipts} />
        ) : confirming || progress ? chosen.map(card => (
          <div key={card.id} className="topic-row">
            <span className="topic-line">{card.line}</span>
            <span className="topic-destination">{card.id} moves to {card.destination}.</span>
          </div>
        )) : <>
        <p className="notice">Remove a tick, then tap Take out: the card then shows as a single card, with Approve and Skip.</p>
        {topic.cards.map(card => {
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
                onClick={() => onToggle(card.id)}
                onKeyDown={(event) => {
                  if (event.key === ' ' || event.key === 'Enter') {
                    event.preventDefault()
                    onToggle(card.id)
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
                <ContextAnchor link={{ label: `${card.id} in Jira`, url: card.cardUrl, unavailableReason: null }} />
              </span>
            </div>
          )
        })}
        </>}
        {error ? <p className="action-error">{error}</p> : null}
      </div>
      <footer className="topic-foot">
        {receipts ? (
          <button className="btn green" type="button" onClick={onCloseReceipts}>Close</button>
        ) : (
          <>
            {unticked && !confirming && !progress ? (
              <button className="btn" type="button" onClick={() => { acceptTap.changed(); onTakeOut() }}>{unticked === 1 ? 'Take out' : `Take out ${unticked} cards`}</button>
            ) : null}
            <p>{progress ? progressSentence(progress) : reading ? `${readingSentence(reading)}.` : n === 0 ? 'No card is ticked.' : (confirming ? 'Only these cards will be accepted.' : `${n} ${n === 1 ? 'card' : 'cards'} selected.`)}</p>
            {progress ? <p className="notice">You can close this list. The cards are accepted in the meantime.</p> : reading ? null : n === 0 ? (
              // Take out must not move to where the green button was.
              <span className="topic-no-accept" />
            ) : !actionsEnabled ? (
              <p className="notice">{liveActionsNotice ?? 'Live actions are switched off.'}</p>
            ) : blocked.length ? (
              <p className="notice">{blocked.join(', ')} may not be accepted here. Take {blocked.length === 1 ? 'this card' : 'these cards'} out of the list.</p>
            ) : confirming ? (
              <button className="btn green" type="button" onClick={() => { if (confirmTap.counts()) onConfirm() }}>
                {confirmLabel}
              </button>
            ) : (
              <button className="btn green" type="button" onClick={() => { if (acceptTap.counts()) { confirmTap.changed(); setConfirming(true) } }}>
                {acceptLabel}
              </button>
            )}
          </>
        )}
      </footer>
    </dialog>
  )
}
