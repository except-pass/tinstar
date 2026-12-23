export class TinsnipsReadError extends Error {
  constructor(message = 'The card could not be read.') {
    super(message)
    this.name = 'TinsnipsReadError'
  }
}

export class TinsnipsNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TinsnipsNotFoundError'
  }
}
