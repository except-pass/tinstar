export function newOperationId(): string {
  return `op-${crypto.randomUUID()}`
}

const NEVER_ARRIVED = 'No connection. Nothing was changed. Try again.'
const MAY_HAVE_ARRIVED = 'No answer. It may have been saved. Check the card before trying again.'

export function neverArrived(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  const message = err instanceof Error ? err.message : ''
  return err instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(message)
}

export function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message === MAY_HAVE_ARRIVED) return MAY_HAVE_ARRIVED
  if (err instanceof Error && err.message === NEVER_ARRIVED) return NEVER_ARRIVED
  return err instanceof Error && err.message ? err.message : fallback
}

export { NEVER_ARRIVED, MAY_HAVE_ARRIVED }
