import { useEffect, useRef, useState } from 'react'
import { Icon } from './icons'

export type SkipChoice = 'later' | 'more_evidence' | 'request_changes'

interface SkipSheetProps {
  cardId: string
  onCancel: () => void
  onLater: () => void
  onNote: (choice: 'more_evidence' | 'request_changes', note: string) => void
}

export function SkipSheet({ cardId, onCancel, onLater, onNote }: SkipSheetProps) {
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
        onCancel()
      }}
    >
      <div className="space">
        <h2 id="skip-title">
          {mode === 'menu'
            ? `Skip ${cardId}?`
            : mode === 'more_evidence'
              ? 'What proof is missing?'
              : 'What should change?'}
        </h2>
        <button className="icon" type="button" aria-label="Close panel" onClick={onCancel}>
          <Icon id="close" />
        </button>
      </div>
      {mode === 'menu' ? (
        <>
          <button className="option" type="button" onClick={onLater}>
            Review later
            <small>Keep this card in your queue.</small>
          </button>
          <button className="option" type="button" onClick={() => setMode('more_evidence')}>
            Get more evidence
            <small>Identify the missing check.</small>
          </button>
          <button className="option" type="button" onClick={() => setMode('request_changes')}>
            Request changes
            <small>Describe what needs fixing.</small>
          </button>
        </>
      ) : (
        <>
          <textarea
            rows={4}
            aria-label="Review note"
            placeholder="Add a note for this card"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="actions">
            <button className="btn" type="button" onClick={onCancel}>
              Cancel
            </button>
            <button
              className="btn green"
              type="button"
              disabled={!note.trim()}
              onClick={() => onNote(mode, note.trim())}
            >
              Save and continue
            </button>
          </div>
        </>
      )}
    </dialog>
  )
}
