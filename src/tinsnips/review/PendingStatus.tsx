import { ignoreKeyRepeat } from './tapGuard'
import { failedDecisions, savingDecisions, savingSummary, type PendingDecision } from './pendingDecisions'

interface PendingStatusProps {
  persisted: boolean
  pending: PendingDecision[]
  onTryAgain?: (entry: PendingDecision) => void
  onLookAgain: (entry: PendingDecision) => void
  omitSavingLine?: boolean
  authRefused?: boolean
  className?: string
}

export function PendingStatus({
  persisted,
  pending,
  onTryAgain,
  onLookAgain,
  omitSavingLine = false,
  authRefused = false,
  className = 'pending-status',
}: PendingStatusProps) {
  const saving = savingDecisions(pending)
  const failed = authRefused ? [] : failedDecisions(pending)
  const waiting = authRefused ? pending : saving.filter(entry => entry.waitingOffline || entry.lost)
  if ((omitSavingLine || saving.length === 0) && waiting.length === 0 && failed.length === 0) return null

  return (
    <div className={className} aria-live="polite">
      {!omitSavingLine && !authRefused && saving.length > 0 ? (
        <p className="pending-line">{savingSummary(saving, persisted)}</p>
      ) : null}
      {waiting.map(entry => (
        <div className="pending-fail" key={`${entry.intent.approveOperationId}:${entry.cardId}`}>
          <div className="pending-fail-text">
            {!authRefused && <strong>{entry.cardTitle}</strong>} <small className="card-key">{entry.cardId}</small>
            <p className="pending-line">
              {authRefused
                ? entry.state === 'failed' && entry.failureKind !== 'uncertain'
                  ? 'Not saved yet.'
                  : entry.sent ? 'The result is not known yet.' : 'Not sent.'
                : entry.lost
                  ? 'No connection. Still checking what was done.'
                  : 'Not sent yet. It goes out when you are online.'}
            </p>
          </div>
        </div>
      ))}
      {failed.map(entry => {
        const lookAgain = entry.failureKind === 'changed' || entry.failureKind === 'gone'
        const retry = lookAgain ? onLookAgain : onTryAgain
        return (
          <div className="pending-fail" key={`${entry.intent.approveOperationId}:${entry.cardId}`}>
            <div className="pending-fail-text">
              {entry.intent.undoUntil && entry.failureKind === 'retryable'
                ? <button className="reopen-card" type="button" onKeyDown={ignoreKeyRepeat}
                    onClick={() => onLookAgain(entry)}>Review {entry.cardId} again</button>
                : <><strong>{entry.cardTitle}</strong> <small className="card-key">{entry.cardId}</small></>}
              <p className="action-error">{entry.error ?? 'Could not save this decision.'}</p>
            </div>
            <button
              className="btn"
              type="button"
              disabled={!retry}
              onKeyDown={ignoreKeyRepeat}
              onClick={() => retry?.(entry)}
            >
              {lookAgain ? 'Look again' : 'Try again'}
            </button>
          </div>
        )
      })}
    </div>
  )
}
