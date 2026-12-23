import { useEffect, useRef } from 'react'
import { Icon } from './icons'
import type { QueueCard } from './types'

export interface CardReceipt {
  id: string
  title: string
  destination: string
  result: string
}

interface BatchDialogProps {
  cards: QueueCard[]
  receipts: CardReceipt[] | null
  onRemove: (id: string) => void
  onCancel: () => void
  onConfirm: () => void
  onCloseReceipts: () => void
}

export function BatchDialog({
  cards,
  receipts,
  onRemove,
  onCancel,
  onConfirm,
  onCloseReceipts,
}: BatchDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const n = cards.length
  const done = cards.filter((card) => card.destination === 'Done').length

  useEffect(() => {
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
      aria-labelledby="title"
      onCancel={(event) => {
        event.preventDefault()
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
          <h2 id="title">Approved {receipts.length} {receipts.length === 1 ? 'card' : 'cards'}</h2>
          {receipts.map((receipt) => (
            <div className="receipt" key={receipt.id}>
              <strong>{receipt.id}</strong> {receipt.title}
              <div>
                <small>
                  {receipt.result} · {receipt.destination}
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
            <span className="mint">Recommended for approval</span>
            <button className="icon" type="button" aria-label="Close" onClick={onCancel}>
              <Icon id="close" />
            </button>
          </div>
          <h2 id="title">
            Approve {n} {n === 1 ? 'card' : 'cards'}?
          </h2>
          <hr />
          <div className="space">
            <p>Done</p>
            <strong>{done}</strong>
          </div>
          <div className="space">
            <p>Waiting for Prod Release</p>
            <strong>{n - done}</strong>
          </div>
          <hr />
          <details open>
            <summary>View selected cards ({n})</summary>
            {cards.map((card) => (
              <div className="batch-row" key={card.id}>
                <span>
                  <small>{card.id}</small> {card.title}
                </span>
                <button type="button" onClick={() => onRemove(card.id)}>
                  Remove
                </button>
              </div>
            ))}
          </details>
          <p className="info">Only these {n} will be approved.</p>
          <div className="actions">
            <button className="btn" type="button" onClick={onCancel}>
              Cancel
            </button>
            <button className="btn green" type="button" onClick={onConfirm} disabled={n === 0}>
              <Icon id="yes" size={17} />
              Approve {n}
            </button>
          </div>
        </>
      )}
    </dialog>
  )
}
