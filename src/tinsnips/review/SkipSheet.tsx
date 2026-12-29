import type { MouseEvent } from 'react'
import { ignoreKeyRepeat } from './tapGuard'
import { useEffect, useRef, useState } from 'react'
import { Icon } from './icons'

interface SkipSheetProps {
  busy: boolean
  error: string | null
  initialNote?: string
  onNoteChange?: (note: string) => void
  onCancel: (event?: MouseEvent<HTMLButtonElement>) => void
  onSendBack: (note: string, event: MouseEvent<HTMLButtonElement>) => void
}

export function SkipSheet({
  busy,
  error,
  initialNote = '',
  onNoteChange,
  onCancel,
  onSendBack,
}: SkipSheetProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [note, setNote] = useState(initialNote)

  useEffect(() => {
    setNote(initialNote)
  }, [initialNote])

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
        onCancel()
      }}
    >
      <div className="space">
        <h2 id="skip-title">What should the team change?</h2>
        <button className="icon" type="button" aria-label="Close panel" onKeyDown={ignoreKeyRepeat} onClick={onCancel}>
          <Icon id="close" />
        </button>
      </div>
      {error ? <p className="action-error">{error}</p> : null}
      <textarea
        autoFocus
        rows={4}
        aria-label="Review note"
        placeholder="Add a note for this card"
        value={note}
        onChange={(event) => {
          const next = event.target.value
          setNote(next)
          onNoteChange?.(next)
        }}
        disabled={busy}
      />
      <div className="actions">
        <button className="btn" type="button" onKeyDown={ignoreKeyRepeat} onClick={onCancel}>
          Cancel
        </button>
        <button
          className="btn green"
          type="button"
          disabled={!note.trim() || busy}
          onKeyDown={ignoreKeyRepeat}
          onClick={event => onSendBack(note, event)}
        >
          Send Back
        </button>
      </div>
    </dialog>
  )
}
