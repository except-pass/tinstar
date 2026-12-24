import type { CardAnswer, CardReceipt, QueueAnswer } from './types'

export interface SkipInput {
  cardId: string
  reviewCycleId: string
  textVersion?: string
  resultVersion?: string
  verdictAt?: string | null
  commentMarks?: CardAnswer['card']['commentMarks']
  packetVersion: string
  path: 'later' | 'more_evidence' | 'request_changes'
  note: string | null
  operationId: string
}

export interface ApproveIntent {
  selectionOperationId: string
  approveOperationId: string
}

export interface ApproveItem {
  resultVersion?: string
  textVersion?: string
  commentMarks?: CardAnswer['card']['commentMarks']
  verdictAt: string | null
  ownerQuestion: string | null
  destination: string | null
  id: string
  packetVersion: string
}

export interface TinSnipsClient {
  readonly sample: boolean
  loadQueue(onCount?: (count: number) => void, wait?: boolean): Promise<QueueAnswer>
  loadCard(cardId: string): Promise<CardAnswer>
  refreshEvidence(cardId: string, operationId: string): Promise<CardAnswer>
  skip(input: SkipInput): Promise<CardReceipt>
  restoreSkip(cardId: string, skipId: string): Promise<void>
  approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
  ): Promise<CardReceipt[]>
  readOperation?(operationId: string): Promise<CardReceipt[] | null>
}

export class SelectionChanged extends Error {
  constructor() {
    super('The selection changed. Check the cards and destinations again before approving.')
  }
}
