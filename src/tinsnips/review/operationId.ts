export function newOperationId(): string {
  return `op-${crypto.randomUUID()}`
}

const NEVER_ARRIVED = 'No connection. Nothing was changed. Try again.'
/** For a read. It says nothing about an action that was sent before. */
const NOT_READ = 'No connection. The review page could not be read. Try again.'
const HINT = 'It may have been saved. Check the card before trying again.'
const MAY_HAVE_ARRIVED = `No answer. ${HINT}`
/** The server refused to say what happened to an action that was sent. */
export const refusedAnswer = (sentence: string) => `${sentence} ${HINT}`
export const mayHaveArrived = (message: string) => message.endsWith(HINT)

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

export { NEVER_ARRIVED, NOT_READ, MAY_HAVE_ARRIVED }
