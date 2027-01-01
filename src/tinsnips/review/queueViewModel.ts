import type { QueueAnswer, QueueCard, TopicCard } from './types'
import { bulkGroups, individualCards } from './queue'

export const grouping = { topics: 'Recommended topics', nested: 'Initiative → Epic', initiative: 'Initiative', epic: 'Epic', none: 'None' }
export const sorting = { touched: 'Last touched', created: 'Created', ready: 'Waiting for review', priority: 'Priority' }
export type View = { group: keyof typeof grouping; sort: keyof typeof sorting; reverse: boolean }
export const defaultView: View = { group: 'topics', sort: 'ready', reverse: false }

export function readView(key: string): View {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (value && Object.hasOwn(grouping, value.group)) {
      if (Object.hasOwn(sorting, value.sort) && typeof value.reverse === 'boolean') return value
      return { ...defaultView, group: value.group }
    }
  } catch { /* A private window can still change view for this visit. */ }
  return defaultView
}

const priorities = ['lowest', 'low', 'normal', 'high', 'highest']
type Meta = QueueCard['metadata']
function value(meta: Meta, sort: View['sort']) {
  if (sort !== 'priority') return Date.parse(meta?.[sort] ?? '')
  const label = meta?.priority?.trim().toLowerCase()
  const rank = priorities.indexOf(label === 'medium' ? 'normal' : label ?? '')
  return rank === -1 ? NaN : -rank
}

export function rowLabel(meta: Meta, sort: View['sort'], now = Date.now()) {
  const num = value(meta, sort)
  if (sort === 'priority') return meta?.priority ? meta.priority + ' priority' : 'Priority unknown'
  const name = sort === 'ready' ? 'Waiting' : sort === 'created' ? 'Created' : 'Touched'
  if (!Number.isFinite(num)) return name + ' time unknown'
  const minutes = Math.max(0, Math.floor((now - num) / 60000))
  const age = minutes >= 1440 ? Math.floor(minutes / 1440) + 'd' : minutes >= 60 ? Math.floor(minutes / 60) + 'h' : minutes + 'm'
  return name + ' ' + age + (sort === 'ready' ? '' : ' ago')
}

export type Section<T> = {
  name: string
  label: string
  parent?: { label: string; total: number }
  cards: T[]
}
type Item = { id: string }
export function sections<T extends Item>(items: T[], rows: Map<string, QueueCard>, view: View,
  topic: (card: T) => string | undefined, order?: Map<string, number>) {
  const meta = (item: T) => rows.get(item.id)?.metadata
  const sorted = [...items].sort((a, b) => {
    // Skipped cards remain available for an explicit reopen, after active reviews.
    const skipped = Number(rows.get(a.id)?.group === 'skipped') - Number(rows.get(b.id)?.group === 'skipped')
    if (skipped) return skipped
    const pinned = (order?.get(a.id) ?? Infinity) - (order?.get(b.id) ?? Infinity)
    if (pinned) return pinned
    const x = value(meta(a), view.sort), y = value(meta(b), view.sort)
    return Number.isNaN(x) !== Number.isNaN(y) ? Number.isNaN(x) ? 1 : -1
      : (x - y) * (view.reverse ? -1 : 1) || a.id.localeCompare(b.id, 'en', { numeric: true })
  })
  // Insertion order ranks both levels by the first matching card, even when names collide.
  const parents = new Map<string, Map<string, Section<T>>>()
  const headings = new Map<string, { label: string; total: number }>()
  for (const item of sorted) {
    const { initiative, epic } = meta(item) ?? {}
    const nested = view.group === 'nested'
    const parent = nested ? initiative?.id ?? '' : ''
    const source = view.group === 'initiative' ? initiative : epic
    const name = view.group === 'topics' ? topic(item) ?? ''
      : view.group === 'none' ? 'all' : JSON.stringify([parent, source?.id])
    const label = view.group === 'topics' ? name : view.group === 'none' ? 'All cards' : source?.name
    const groups = parents.get(parent) ?? new Map<string, Section<T>>()
    parents.set(parent, groups)
    const section: Section<T> = groups.get(name) ?? { name, label: label || 'Ungrouped', cards: [] as T[] }
    if (nested) {
      const heading = headings.get(parent) ?? { label: initiative?.name ?? 'Ungrouped', total: 0 }
      if (!groups.size) section.parent = heading
      heading.total++
      headings.set(parent, heading)
    }
    section.cards.push(item)
    groups.set(name, section)
  }
  return [...parents.values()].flatMap(groups => [...groups.values()])
}

export function queueView(answer: QueueAnswer, view: View, order?: Map<string, number>) {
  const rows = new Map(answer.cards.map(row => [row.id, row]))
  // An active summary taken out of Bulk keeps its recommended topic alongside a requested Snip.
  // After Skip, only the source can assign a topic to a card returning to the queue.
  for (const card of answer.takenOut ?? []) {
    if (!rows.has(card.id) && card.group !== 'skipped') rows.set(card.id, card)
  }
  const topics = new Map<string, string>()
  const bulk = bulkGroups(answer).flatMap(group => {
    for (const row of group.cards) topics.set(row.id, group.name)
    return group.cards
  })
  // Keep a legacy cached queue in its existing review order until its first enriched response.
  const legacy = view.sort === 'ready' && !answer.cards.some(card => card.metadata)
  const arrange = <T extends Item>(cards: T[]) => sections(cards, rows, view, card =>
    topics.get(card.id) ?? rows.get(card.id)?.topicName ?? rows.get(card.id)?.topic ?? undefined,
    legacy ? new Map(cards.map((card, i) => [card.id, i])) : order)
  return { rows, topics, arrange, bulk: arrange<TopicCard>(bulk), single: arrange(individualCards(answer)) }
}
export type QueueViewModel = ReturnType<typeof queueView>
