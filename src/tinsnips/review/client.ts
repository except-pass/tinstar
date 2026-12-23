import type { CardAnswer, CardReceipt, QueueAnswer } from './types'

export interface SkipInput {
  cardId: string
  reviewCycleId: string
  packetVersion: string
  path: 'later' | 'more_evidence' | 'request_changes'
  note: string | null
}

export interface TinSnipsClient {
  readonly sample: boolean
  loadQueue(): Promise<QueueAnswer>
  loadCard(cardId: string): Promise<CardAnswer>
  refreshEvidence(cardId: string): Promise<CardAnswer>
  skip(input: SkipInput): Promise<void>
  approve(cardIds: string[], snapshotId: string): Promise<CardReceipt[]>
}
