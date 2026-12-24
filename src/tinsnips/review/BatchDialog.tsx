import { useEffect, useRef } from 'react'
import { Icon } from './icons'
import { useTapGuard } from './tapGuard'
import type { CardReceipt, QueueCard } from './types'

interface BatchDialogProps {
  cards: QueueCard[]
  receipts: CardReceipt[] | null
  actionsEnabled: boolean
  liveActionsNotice: string | null
  busy: boolean
  error: string | null
  onRemove: (id: string) => void
  onCancel: () => void
  onConfirm: () => void
  onCloseReceipts: () => void
}

function receiptSummary(receipts: CardReceipt[]) {
  return (['accepted', 'skipped', 'failed', 'uncertain'] as const).flatMap(result => {
    const count = receipts.filter(item => item.result === result).length
    return count ? [`${count} ${result}`] : []
  }).join(', ') || 'No receipts received'
}

export function BatchDialog({
  cards,
  receipts,
  actionsEnabled,
  liveActionsNotice,
  busy,
  error,
  onRemove,
  onCancel,
  onConfirm,
  onCloseReceipts,
}: BatchDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const confirmTap = useTapGuard()
  const n = cards.length
  const done = cards.filter((card) => card.destination === 'Done').length
  const waiting = cards.filter((card) => card.destination === 'Waiting for Prod Release').length
  const titles = new Map(cards.map((card) => [card.id, card.preparedTitle ?? card.title]))

  useEffect(() => {
    confirmTap.changed()
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
  }, [])

  return (
    <dialog
      id="modal"
      ref={dialogRef}
      aria-labelledby="batch-title"
      onCancel={(event) => {
        event.preventDefault()
        if (busy) return
        if (receipts) onCloseReceipts()
        else onCancel()
      }}
    >
      {receipts ? (
        <>
          <div className="space">
            <span className="mint">Approval receipts</span>
            <button className="icon" type="button" aria-label="Close" onClick={onCloseReceipts}>
              <Icon id="close" />
            </button>
          </div>
          <h2 id="batch-title">{receiptSummary(receipts)}</h2>
          {receipts.map((receipt) => (
            <div className="receipt" key={receipt.id}>
              <strong>{titles.get(receipt.id) ?? receipt.title}</strong>
              <div>
                <small>
                  {receipt.result}
                  {receipt.reason ? ` · ${receipt.reason.replace(/\.{2,}/g, '.')}` : ''}
                  {receipt.destination ? ` · ${receipt.destination}` : ''}
                </small>
              </div>
            </div>
          ))}
          <div className="actions">
            <button className="btn green" type="button" onClick={onCloseReceipts}>
              Close
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="space">
            <span className="mint">Inspector’s recommendations</span>
            <button className="icon" type="button" aria-label="Close" onClick={onCancel} disabled={busy}>
              <Icon id="close" />
            </button>
          </div>
          <h2 id="batch-title">
            Approve {n} {n === 1 ? 'card' : 'cards'}?
          </h2>
          {!actionsEnabled ? (
            <p className="notice">{liveActionsNotice ?? 'Live actions are switched off.'}</p>
          ) : null}
          {error ? <p className="action-error">{error}</p> : null}
          <hr />
          <div className="space">
            <p>Done</p>
            <strong>{done}</strong>
          </div>
          <div className="space">
            <p>Waiting for Prod Release</p>
            <strong>{waiting}</strong>
          </div>
          <hr />
          <details>
            <summary>View selected cards ({n})</summary>
            {cards.map((card) => (
              <div className="batch-row" key={card.id}>
                <span>
                  <small className="card-key">{card.id}</small> {card.preparedTitle ?? card.title}
                </span>
                <button type="button" onClick={() => onRemove(card.id)} disabled={busy}>
                  Remove
                </button>
              </div>
            ))}
          </details>
          <p className="info">Only these {n} will be approved.</p>
          <div className="actions">
            <button className="btn" type="button" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            {actionsEnabled ? (
              <button
                className="btn green"
                type="button"
                onClick={() => { if (confirmTap.counts()) onConfirm() }}
                disabled={n === 0 || busy}
              >
                <Icon id="yes" size={17} />
                Approve {n}
              </button>
            ) : null}
          </div>
        </>
      )}
    </dialog>
  )
}
