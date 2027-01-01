import type { CardAnswer, CardReceipt, QueueAnswer } from './types'

export interface SkipInput {
  cardId: string
  reviewCycleId: string
  textVersion?: string
  snipVersion?: string
  resultVersion?: string
  verdictAt?: string | null
  commentMarks?: CardAnswer['card']['commentMarks']
  packetVersion: string
  path: 'later' | 'request_changes'
  note: string | null
  operationId: string
}

export interface MakeSnipInput {
  cardId: string
  reviewCycleId: string
  snipVersion?: string
  resultVersion?: string
  packetVersion?: string | null
  operationId: string
}

export class ApprovalCancelled extends Error {}

export interface ApproveIntent {
  undoUntil?: number
  selectionOperationId: string
  approveOperationId: string
}

export interface ApproveItem {
  snipVersion?: string
  resultVersion?: string
  textVersion?: string
  commentMarks?: CardAnswer['card']['commentMarks']
  verdictAt: string | null
  ownerQuestion: string | null
  destination: string | null
  id: string
  packetVersion: string
}

export interface ApproveProgress {
  deliveringNote?: boolean
  done: number
  total: number
  /** The last look at the server failed. The acceptance itself goes on. */
  lost: boolean
}

export interface TinSnipsClient {
  readonly sample: boolean
  loadQueue(onCount?: (count: number) => void, wait?: boolean): Promise<QueueAnswer>
  /** With `fresh` the server reads the card now. Otherwise it may answer with its last copy. */
  loadCard(cardId: string, fresh?: boolean, prefetch?: boolean): Promise<CardAnswer>
  skip(input: SkipInput, onProgress?: (progress: ApproveProgress) => void): Promise<CardReceipt>
  restoreSkip(cardId: string, skipId: string): Promise<void>
  makeSnip?(input: MakeSnipInput): Promise<{ state: 'preparing' | 'ready' | 'fallback'; snipReadyAt?: string; snipStep?: string }>
  undoApproval?(id: string): Promise<void>
  approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
    onProgress?: (progress: ApproveProgress) => void,
  ): Promise<CardReceipt[]>
  /** Returns null for an unknown operation. With stopOffline, a lost lookup while offline throws UnknownOutcome. */
  followOperation?(operationId: string, onProgress: (progress: ApproveProgress) => void, stopOffline?: boolean, retryComment?: boolean): Promise<CardReceipt[] | null>
}

export class UnknownOutcome extends Error {}

export class SelectionChanged extends Error {
  readonly detail?: string
  readonly recordedAt?: string
  constructor(detail?: string, recordedAt?: string) {
    super(detail ?? 'The selection changed. Check the cards and destinations again before approving.')
    this.detail = detail
    this.recordedAt = recordedAt
  }
}
