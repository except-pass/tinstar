export class TinsnipsReadError extends Error {
  constructor(message = 'The card could not be read.') {
    super(message)
    this.name = 'TinsnipsReadError'
  }
}

/** Names a fault for the log. The message is left out because it can quote card text. */
export function faultLine(error: unknown): string {
  if (!(error instanceof Error)) return 'Unknown error'
  return `${error.name} ${/^\s+at .*$/m.exec(error.stack ?? '')?.[0].trim() ?? ''}`.trim()
}

export class TinsnipsNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TinsnipsNotFoundError'
  }
}
