import { useEffect, useRef, useState } from 'react'
import { Icon } from './icons'

interface SkipSheetProps {
  cardId: string
  busy: boolean
  error: string | null
  onCancel: () => void
  onLater: () => void
  onNote: (choice: 'more_evidence' | 'request_changes', note: string) => void
}

export function SkipSheet({ cardId, busy, error, onCancel, onLater, onNote }: SkipSheetProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [mode, setMode] = useState<'menu' | 'more_evidence' | 'request_changes'>('menu')
  const [note, setNote] = useState('')

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
  }, [])

  return (
    <dialog
      id="sheet"
      ref={dialogRef}
      aria-labelledby="skip-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onCancel()
      }}
    >
      <div className="space">
        <h2 id="skip-title">
          {mode === 'menu'
            ? `Skip ${cardId}?`
            : mode === 'more_evidence'
              ? 'What proof is missing?'
              : 'What should the team change?'}
        </h2>
        <button className="icon" type="button" aria-label="Close panel" onClick={onCancel} disabled={busy}>
          <Icon id="close" />
        </button>
      </div>
      {busy && mode === 'more_evidence' && <p role="status">Checking the requested evidence.</p>}
      {error ? <p className="action-error">{error}</p> : null}
      {mode === 'menu' ? (
        <>
          <button className="option" type="button" onClick={onLater} disabled={busy}>
            Review later
            <small>Keep this card in your queue.</small>
          </button>
          <button className="option" type="button" onClick={() => setMode('more_evidence')} disabled={busy}>
            Get more evidence
            <small>Identify the missing check.</small>
          </button>
          <button className="option" type="button" onClick={() => setMode('request_changes')} disabled={busy}>
            Send back
            <small>Send this card back to the team with your words.</small>
          </button>
        </>
      ) : (
        <>
          <textarea
            autoFocus
            rows={4}
            aria-label="Review note"
            placeholder="Add a note for this card"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            disabled={busy}
          />
          <div className="actions">
            <button className="btn" type="button" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            <button
              className="btn green"
              type="button"
              disabled={!note.trim() || busy}
              onClick={() => onNote(mode, note)}
            >
              {mode === 'request_changes' ? 'Send back' : 'Save and continue'}
            </button>
          </div>
        </>
      )}
    </dialog>
  )
}
