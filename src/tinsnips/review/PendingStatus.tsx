import { failedDecisions, savingDecisions, savingSummary, type PendingDecision } from './pendingDecisions'

interface PendingStatusProps {
  pending: PendingDecision[]
  onTryAgain: (entry: PendingDecision) => void
  onLookAgain: (entry: PendingDecision) => void
  omitSavingLine?: boolean
  className?: string
}

export function PendingStatus({
  pending,
  onTryAgain,
  onLookAgain,
  omitSavingLine = false,
  className = 'pending-status',
}: PendingStatusProps) {
  const saving = savingDecisions(pending)
  const failed = failedDecisions(pending)
  if ((omitSavingLine || saving.length === 0) && failed.length === 0) return null

  return (
    <div className={className} aria-live="polite">
      {!omitSavingLine && saving.length > 0 ? (
        <p className="pending-line">{savingSummary(saving)}</p>
      ) : null}
      {failed.map(entry => (
        <div className="pending-fail" key={entry.cardId}>
          <div className="pending-fail-text">
            <strong>{entry.cardTitle}</strong> <small className="card-key">{entry.cardId}</small>
            <p className="action-error">{entry.error ?? 'Could not save this decision.'}</p>
          </div>
          <button
            className="btn"
            type="button"
            onClick={() => entry.failureKind === 'changed' ? onLookAgain(entry) : onTryAgain(entry)}
          >
            {entry.failureKind === 'changed' ? 'Look again' : 'Try again'}
          </button>
        </div>
      ))}
    </div>
  )
}
