import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { tendWakeEventId, tendWakeEventType, tendWakeTopic } from '../../../event-publisher/tendWake.js'
import { writeFileAtomic } from '../inspector/producer/ffmpegRunner'
import type { TswTendConfig } from './config'
import { lacksNamedReviewer, type TendJiraAdapter, type TendWakeFact } from './tswTend'
import { jiraWorkReadback } from './workReadback'

const DAY_MS = 24 * 60 * 60_000
const REVIEW_STATUS = 'Ready for Review'

export type TendReviewListFact = Omit<TendWakeFact, 'change'> & {
  change: {
    field: 'tend'
    after: {
      to_status: typeof REVIEW_STATUS
      reason: 'review_list'
      detail: string
      cards: Array<{ key: string; url: string; owner: string | null; assignee: string | null }>
    }
  }
}

const recordSchema = z.object({
  /** When the first review since the last list arrived, or null. */
  arrived: z.string().datetime().nullable(),
  /** UTC date the last list was sent, or null. */
  lastListDate: z.string().date().nullable(),
})
type ReviewListRecord = z.infer<typeof recordSchema>

const utcDate = (time: number) => new Date(time).toISOString().slice(0, 10)

/** Bundles reviews without a named reviewer into at most one wake a day. */
export class TendReviewList {
  private readonly path: string
  private readonly now: () => number
  private record: ReviewListRecord
  private arrivals = 0
  private running = false

  constructor(private readonly deps: {
    jira: Pick<TendJiraAdapter, 'cloudId' | 'projectId' | 'jiraSite' | 'waitingForTendCards'>
    config: TswTendConfig
    configRoot: string
    publish: (list: TendReviewListFact) => Promise<void>
    log: (message: string, detail?: Record<string, unknown>) => void
    warn: (message: string) => void
    now?: () => number
  }) {
    this.path = join(deps.configRoot, 'tsw-tend-review-list.json')
    this.now = deps.now ?? Date.now
    this.record = this.load()
  }

  private load(): ReviewListRecord {
    try {
      return recordSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.deps.warn('The review list record is unreadable; continuing as if no review had arrived')
      }
      return { arrived: null, lastListDate: null }
    }
  }

  private save(record: ReviewListRecord) {
    writeFileAtomic(this.path, JSON.stringify(record), 0o600)
    this.record = record
  }

  /** Durable on return, so the caller may acknowledge the event. */
  recordArrival(occurredAt: string) {
    this.arrivals += 1
    const parsed = Date.parse(occurredAt)
    const time = Number.isFinite(parsed) ? Math.min(parsed, this.now()) : this.now()
    const { arrived } = this.record
    if (arrived && Date.parse(arrived) <= time) return
    this.save({ ...this.record, arrived: new Date(time).toISOString() })
  }

  /** The date of the list that is due now, or null. */
  private dueDate(): string | null {
    const { arrived, lastListDate } = this.record
    if (!arrived) return null
    const now = this.now()
    let hour = new Date(now).setUTCHours(this.deps.config.reviewListHourUtc, 0, 0, 0)
    if (hour > now) hour -= DAY_MS
    // A review that arrives after today's hour waits for tomorrow's.
    if (Date.parse(arrived) > hour) return null
    const date = utcDate(hour)
    // A late list counts for the day it was sent, which keeps it to one a day.
    return lastListDate && date <= lastListDate ? null : date
  }

  /** Reads Jira only when a list is due. A failure leaves the arrival recorded for the next look. */
  async sendIfDue(): Promise<void> {
    if (this.running) return
    const date = this.dueDate()
    if (!date) return
    this.running = true
    try {
      const { config, jira } = this.deps
      const arrivalsBefore = this.arrivals
      const live = await jira.waitingForTendCards({ waitingStatus: REVIEW_STATUS })
      const cards = live
        .filter(card => card.status === REVIEW_STATUS && config.projectKeys.includes(card.projectKey) && lacksNamedReviewer(card, config))
        .map(({ key, url, owner, assignee }) => ({ key, url, owner, assignee }))
        .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }))
      if (cards.length) await this.publish(date, cards)
      // Set first: a failed write after a sent list must not send it again every minute.
      this.record = {
        // A review that arrived during the read may be missing from it.
        arrived: this.arrivals === arrivalsBefore ? null : new Date(this.now()).toISOString(),
        lastListDate: cards.length ? utcDate(this.now()) : this.record.lastListDate,
      }
      this.save(this.record)
    } finally {
      this.running = false
    }
  }

  private async publish(date: string, cards: TendReviewListFact['change']['after']['cards']) {
    const { config, jira, log } = this.deps
    const detail = cards.length === 1
      ? '1 card is Ready for Review without a named reviewer'
      : `${cards.length} cards are Ready for Review without a named reviewer`
    if (config.dryRun) {
      log('dry-run: would emit PM agent review list', { cards: cards.length })
      return
    }
    const subjectId = `jira:review-list:${jira.cloudId}:${jira.projectId}`
    const at = new Date(this.now()).toISOString()
    await this.deps.publish({
      schema: 'event-publisher.event.v1',
      kind: 'fact',
      event_id: tendWakeEventId([jira.cloudId, jira.projectId, 'review_list', date]),
      event_type: tendWakeEventType,
      topic: tendWakeTopic(subjectId),
      observed_at: at,
      occurred_at: at,
      source: {
        provider: 'jira',
        source_id: `jira:cloud:${jira.cloudId}:project:${jira.projectId}`,
        cloud_id: jira.cloudId,
        site: jira.jiraSite,
        project_id: jira.projectId,
      },
      subject: { type: 'ticket', id: subjectId },
      change: {
        field: 'tend',
        after: jiraWorkReadback({ to_status: REVIEW_STATUS, reason: 'review_list' as const, detail, cards }),
      },
    })
    log('Sent the daily review list', { cards: cards.length })
  }
}
