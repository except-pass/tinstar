import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import type { TinsnipsCardAnswer, TinsnipsQueueAnswer } from '../../src/shared/tinsnipsApi'
import { mapCardAnswer, mapQueueAnswer } from '../../src/tinsnips/review/mapAnswer'
import type { ApproveIntent, ApproveItem, SkipInput, TinSnipsClient } from '../../src/tinsnips/review/client'
import type { CardAnswer, CardReceipt, QueueAnswer } from '../../src/tinsnips/review/types'

function cloneQueue(): TinsnipsQueueAnswer {
  return structuredClone(TINSNIPS_API_FIXTURE_V1.queue)
}

function cloneCards(): TinsnipsCardAnswer[] {
  return structuredClone(TINSNIPS_API_FIXTURE_V1.cards)
}

export class SampleTinSnipsClient implements TinSnipsClient {
  readonly sample = true
  private queue = cloneQueue()
  private cards = cloneCards()

  async loadQueue(): Promise<QueueAnswer> {
    return mapQueueAnswer(this.queue)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    const card = this.cards.find((item) => item.packet.card_key === cardId)
    if (!card) throw new Error(`Sample card ${cardId} is not in this fixture.`)
    return mapCardAnswer(card)
  }

  async refreshEvidence(cardId: string, _operationId: string): Promise<CardAnswer> {
    return this.loadCard(cardId)
  }

  async skip(input: SkipInput): Promise<CardReceipt> {
    this.queue.cards = this.queue.cards.map((card) =>
      card.card_key === input.cardId
        ? { ...card, skip_path: input.path, bucket: 'needs_input', eligible: false }
        : card,
    )
    const detail = this.cards.find(item => item.packet.card_key === input.cardId)
    if (detail) {
      detail.skip_path = input.path
      detail.bucket = 'needs_input'
      detail.eligible = false
      if (input.path === 'more_evidence' && input.note) {
        detail.evidence_requests.push({
          request_id: input.operationId, card_key: input.cardId, review_cycle_id: input.reviewCycleId,
          text: input.note, requested_at: new Date().toISOString(), state: 'open', result: null,
        })
      }
    }
    this.recount()
    return {
      id: input.cardId,
      title: this.queue.cards.find((card) => card.card_key === input.cardId)?.card_title ?? input.cardId,
      destination: null,
      result: 'skipped',
      reason: input.path === 'request_changes' ? input.note : null,
      receipt: `sample-skip-${input.operationId}`,
    }
  }

  async restoreSkip(cardId: string): Promise<void> {
    this.queue.cards = this.queue.cards.map((card) =>
      card.card_key === cardId ? { ...card, skip_path: null, bucket: 'needs_input', eligible: true } : card,
    )
    const detail = this.cards.find(item => item.packet.card_key === cardId)
    if (detail) {
      detail.skip_path = null
      detail.eligible = true
    }
    this.recount()
  }

  async approve(items: ApproveItem[], _snapshotId: string, _intent: ApproveIntent, _purpose: 'single' | 'batch' | 'topic'): Promise<CardReceipt[]> {
    const cardIds = items.map((item) => item.id)
    const receipts = cardIds.map((id) => {
      const card = this.queue.cards.find((item) => item.card_key === id)
      return {
        id,
        title: card?.card_title ?? id,
        destination: card?.destination ?? null,
        result: 'accepted' as const,
        reason: null,
        receipt: 'Sample approval recorded',
      }
    })
    const gone = new Set(cardIds)
    this.queue.cards = this.queue.cards.filter((card) => !gone.has(card.card_key))
    this.cards = this.cards.filter((card) => !gone.has(card.packet.card_key))
    this.queue.topics = (this.queue.topics ?? []).map(group => ({
      ...group, cards: group.cards.filter(card => !gone.has(card.card_key)),
    })).filter(group => group.cards.length)
    this.recount()
    return receipts
  }

  private recount(): void {
    this.queue.counts = {
      needs_input: this.queue.cards.filter((card) => card.bucket === 'needs_input').length,
      recommended: this.queue.cards.filter((card) => card.bucket === 'recommended').length,
      gathering: this.queue.cards.filter((card) => card.bucket === 'gathering').length,
    }
  }
}

export const SAMPLE_QUEUE: QueueAnswer = mapQueueAnswer(TINSNIPS_API_FIXTURE_V1.queue)
