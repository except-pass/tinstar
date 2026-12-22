import { checkInTime } from '../../shared/checkIn'
import {
  eventerCardWaitSchema,
  type EventerCardWait,
  type EventerFreshness,
  type EventerSourceHealth,
} from '../../shared/eventer'
import { redactSourceText } from '../../shared/searchDocuments'
import { waitingForTypes, type WaitingForType } from '../../shared/waitingForPolicy'
import { ageObservation, type Observation } from '../reconciliation/observation'
import { redactJiraLink, redactJiraText } from '../reconciliation/workReadback'
import type { WorkCard, WorkData } from '../reconciliation/workReader'

export interface BoardSourceSync {
  source_id: string
  provider: string
  health: EventerSourceHealth['health']
  reason: string | null
  last_observed_at: string | null
  last_success_at: string | null
  fresh_until: string | null
  complete: boolean
  cards: EventerCardWait[]
  nonWaitingStatuses: Map<string, string>
}

function isCredentialFreeHttpUrl(value: string): boolean {
  if (value.charCodeAt(0) < 32 || value.startsWith('//') || value.includes('\\') || /[\t\r\n]/.test(value)) return false
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

function safeCardUrl(card: WorkCard, cardKey: string, isJira: boolean): string {
  const raw = (card.url ?? '').trim()
  if (raw) {
    const redacted = isJira ? redactJiraLink(raw) : raw
    if (redacted.length <= 2048 && isCredentialFreeHttpUrl(redacted)) return redacted
  }
  const fallback = isJira
    ? `https://tinstar.invalid/cards/${encodeURIComponent(cardKey)}`
    : `https://www.notion.so/${encodeURIComponent(card.id)}`
  return fallback.slice(0, 2048)
}

function cardProject(card: WorkCard, cardKey: string, redact: (text: string) => string): string {
  for (const field of ['Epic', 'Initiative', 'Area', 'Sub-area', 'Project'] as const) {
    const value = card.properties[field]?.value
    if (typeof value === 'string' && value.trim()) {
      return redact(value.trim()).slice(0, 256) || 'General'
    }
  }
  const prefix = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/.exec(cardKey)?.[1]
  if (prefix) return prefix.slice(0, 256)
  return 'General'
}

function cardWaitType(card: WorkCard): WaitingForType {
  const raw = String(card.properties['Waiting For Type']?.value ?? '').trim()
  if ((waitingForTypes as readonly string[]).includes(raw)) return raw as WaitingForType
  const nextAction = String(card.properties['Next action']?.value ?? '').trim()
  return nextAction ? 'Actor' : 'Event'
}

function cardNextCheckIn(card: WorkCard): string | null {
  const raw = card.properties['Next check-in']?.value as { start?: string; time_zone?: string } | null | undefined
  if (!raw?.start) return null
  const ms = checkInTime(raw.start, raw.time_zone)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function cardSourceId(card: WorkCard): string {
  if (card.source?.provider === 'jira') {
    return card.source.synthetic ? 'board:jira-pilot' : 'board:jira'
  }
  return 'board:notion'
}

export function workCardToEventerCard(
  card: WorkCard,
  freshness: EventerFreshness,
): EventerCardWait {
  const isJira = card.source?.provider === 'jira'
  const redact = isJira ? redactJiraText : redactSourceText
  const cardId = card.id.trim().slice(0, 256)
  const cardKey = (card.source?.displayKey?.trim() || cardId).slice(0, 256)
  const title = redact(String(card.properties.Name?.value ?? '').trim()).slice(0, 256) || cardKey
  const status = redact(String(card.properties.Status?.value ?? '').trim()).slice(0, 256) || 'Waiting For'
  const waitType = cardWaitType(card)
  const rawWaitText = String(card.properties['Waiting For']?.value ?? '').trim() ||
    String(card.properties['Next action']?.value ?? '').trim() ||
    'Waiting (condition not recorded)'
  const waitText = redact(rawWaitText).slice(0, 4000) || 'Waiting (condition not recorded)'
  const rawOwner = String(card.properties.Owner?.value ?? '').trim()
  const owner = rawOwner ? redact(rawOwner).slice(0, 256) || null : null
  const rawWaitId = String(card.properties['Waiting For ID']?.value ?? '').trim()
  const waitId = rawWaitId ? redact(rawWaitId).slice(0, 256) || null : null
  const waitingOn: EventerCardWait['waiting_on'] = waitType === 'Work'
    ? { kind: 'card', label: waitId ?? 'Linked card', id: waitId }
    : waitType === 'Actor'
      ? { kind: 'person', label: waitId ?? 'Actor', id: waitId }
      : { kind: 'event', label: (waitId ?? waitText).slice(0, 256) || 'Event', id: waitId }

  return eventerCardWaitSchema.parse({
    card_id: cardId,
    card_key: cardKey,
    title,
    url: safeCardUrl(card, cardKey, isJira),
    project: cardProject(card, cardKey, redact),
    status,
    wait_type: waitType,
    wait_generation: null,
    wait_text: waitText,
    owner,
    waiting_on: waitingOn,
    wiring_status: 'unwired',
    listener_ids: [],
    next_check_in: cardNextCheckIn(card),
    freshness,
  })
}

function sourceHealthValue(
  obs: { status: string; coverage: string; hasMore?: boolean; error: string | null },
): EventerSourceHealth['health'] {
  if (obs.status === 'fresh' && obs.coverage === 'complete' && !obs.hasMore) return 'ok'
  if (obs.status === 'fresh' || obs.status === 'partial') return 'partial'
  if (obs.status === 'stale') return 'stale'
  return obs.error ? 'unavailable' : 'unknown'
}

function sourceMetaFor(name: string): { sourceId: string; provider: string } {
  if (name === 'jira') return { sourceId: 'board:jira', provider: 'jira' }
  if (name === 'jira-pilot') return { sourceId: 'board:jira-pilot', provider: 'jira' }
  if (name === 'notion') return { sourceId: 'board:notion', provider: 'notion' }
  return { sourceId: 'board:work', provider: 'work' }
}

export function boardObservationToSync(
  observation: Observation<WorkData>,
  nowMs = Date.now(),
): BoardSourceSync[] {
  const aged = ageObservation(observation, nowMs)
  const rawSources = aged.sources?.length
    ? aged.sources
    : [{
        source: 'work',
        status: aged.status,
        coverage: aged.coverage,
        observedAt: aged.observedAt,
        attemptedAt: aged.attemptedAt,
        expiresAt: aged.expiresAt,
        error: aged.error,
        hasMore: aged.data?.hasMore,
      }]

  const singleSource = rawSources.length === 1 ? sourceMetaFor(rawSources[0]!.source).sourceId : null
  const bySourceId = new Map<string, BoardSourceSync>()
  for (const src of rawSources) {
    const { sourceId, provider } = sourceMetaFor(src.source)
    const health = sourceHealthValue({ ...ageObservation({ ...src, data: null }, nowMs), hasMore: src.hasMore })
    const reason = src.error ?? (
      health === 'ok' ? null
        : health === 'stale' ? 'Board data is stale'
          : health === 'partial' ? 'Board coverage is partial'
            : health === 'unavailable' ? 'Board source is unavailable'
              : 'Board coverage is unknown'
    )
    bySourceId.set(sourceId, {
      source_id: sourceId,
      provider,
      health,
      reason,
      last_observed_at: health === 'unknown' ? null : src.observedAt ?? src.attemptedAt,
      last_success_at: src.observedAt,
      fresh_until: src.expiresAt,
      complete: health === 'ok',
      cards: [],
      nonWaitingStatuses: new Map(),
    })
  }

  for (const card of aged.data?.cards ?? []) {
    const targetId = singleSource ?? cardSourceId(card)
    const bucket = bySourceId.get(targetId) ?? [...bySourceId.values()][0]
    if (!bucket) continue
    const rawStatus = String(card.properties.Status?.value ?? '').trim()
    const isWaiting = !card.archived && !card.in_trash && rawStatus === 'Waiting For'
    if (isWaiting) {
      const freshness: EventerFreshness = bucket.complete ? 'fresh' : 'stale'
      bucket.cards.push(workCardToEventerCard(card, freshness))
    } else {
      const isJira = card.source?.provider === 'jira'
      const redact = isJira ? redactJiraText : redactSourceText
      const endedStatus = (card.archived || card.in_trash) && rawStatus === 'Waiting For'
        ? 'Archived'
        : redact(rawStatus).slice(0, 256) || 'No longer waiting'
      bucket.nonWaitingStatuses.set(card.id.trim().slice(0, 256), endedStatus)
    }
  }

  return [...bySourceId.values()]
}
