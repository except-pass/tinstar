// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { defaultView, grouping, readView, rowLabel, sections, type View } from '../../src/tinsnips/review/queueViewModel'
import type { QueueCard } from '../../src/tinsnips/review/types'
import { reviewQueueMetadata } from '../../src/server/reconciliation/reviewQueueMeta'

const now = Date.UTC(2026, 5, 1)
const ago = (hours: number) => new Date(now - hours * 3600000).toISOString()
const row = (id: string, metadata?: QueueCard['metadata']) => ({ id, metadata } as QueueCard)
const examples = [
  row('A', { touched: ago(1), created: ago(12 * 24), ready: ago(4 * 24), priority: 'Normal' }),
  row('B', { touched: ago(3), created: ago(30 * 24), ready: ago(24), priority: 'High' }),
  row('C', { touched: ago(2), created: ago(20 * 24), ready: ago(48), priority: 'Low' }),
  row('E'), row('D'),
]
const arrange = (cards: QueueCard[], view: View, order?: Map<string, number>) =>
  sections(cards, new Map(cards.map(card => [card.id, card])), view, card => card.topicName ?? undefined, order)

describe('queue presentation', () => {
  it.each([
    ['touched', 'BCA', 'ACB', 'Touched 1h ago'], ['created', 'BCA', 'ACB', 'Created 12d ago'],
    ['ready', 'ACB', 'BCA', 'Waiting 4d'], ['priority', 'BAC', 'CAB', 'Normal priority'],
  ] as const)('%s uses source values, unknowns last, stable ties in either direction', (sort, forward, reverse, label) => {
    for (const flip of [true, false]) {
      const sorted = arrange(examples, { group: 'none', sort, reverse: flip })
      expect(sorted.flatMap(group => group.cards.map(card => card.id)).join('')).toBe((flip ? reverse : forward) + 'DE')
    }
    expect(rowLabel(examples[0]!.metadata, sort, now)).toBe(label)
  })
  it('preserves reviewer choices and replaces a retired duration sort with longest waiting', () => {
    localStorage.setItem('one', JSON.stringify({ group: 'nested', sort: 'created', reverse: true }))
    localStorage.setItem('two', JSON.stringify({ group: 'epic', sort: 'duration', reverse: true }))
    expect(readView('one')).toEqual({ group: 'nested', sort: 'created', reverse: true })
    expect(readView('two')).toEqual({ ...defaultView, group: 'epic' })
    expect(readView('other')).toEqual(defaultView)
  })
  it('ranks nested groups and keeps all duplicate names and missing parents in a large queue', () => {
    const cards = Array.from({ length: 122 }, (_, i) => ({
      ...row(String(i), { initiative: i % 7 ? { id: String(i % 3), name: 'Team' } : undefined,
        epic: i % 5 ? { id: String(i % 6), name: 'Feature' } : undefined, ready: ago(i) }),
      topicName: String(i % 4),
    }))
    for (const group of Object.keys(grouping) as View['group'][]) {
      const groups = arrange(cards, { ...defaultView, group })
      expect(groups.flatMap(g => g.cards.map(card => Number(card.id))).sort((a, b) => a - b)).toEqual(cards.map((_, i) => i))
      if (group === 'nested') {
        // First appearances in descending wait order are 121, 120, 119 (no parent), then 118.
        expect(groups.filter(g => g.parent).map(g => g.parent?.total)).toEqual([35, 35, 18, 34])
        expect(groups[0]?.cards[0]?.id).toBe('121')
        expect(groups.some(g => g.label === 'Ungrouped')).toBe(true)
      } else expect(groups).toHaveLength({ topics: 4, none: 1, initiative: 4, epic: 7 }[group])
    }
  })
  it('appends arrivals without resorting previously seen cards during a review', () => {
    const previous = new Map([['B', 0], ['A', 1], ['C', 2]])
    const sorted = arrange([...examples, row('F', { ready: ago(200) })], defaultView, previous)
    expect(sorted.flatMap(g => g.cards.map(card => card.id))).toEqual(['B', 'A', 'C', 'F', 'D', 'E'])
  })
})

it('reads the current ready interval and shared hierarchy in batches without inventing missing history', async () => {
  const calls: object[] = []
  const result = await reviewQueueMetadata(['1', '2'], '7', '42', async body => {
    calls.push(body)
    const parent = { id: '3', fields: { summary: 'Panel', issuetype: { id: '42' } } }
    const fields = { project: { id: '7' }, status: { name: 'Ready for Review' }, parent, created: ago(90), priority: { name: 'High' } }
    const entered = { field: 'status', toString: 'Ready for Review' }
    return { issues: calls.length === 1 ? [
      { id: '1', fields, changelog: { total: 3, histories: [
        { created: ago(40), items: [entered] }, { created: ago(20), items: [{ field: 'status', toString: 'Open' }] },
        { created: ago(3), items: [entered] },
      ] } }, { id: '2', fields, changelog: { total: 400, histories: [] } },
    ] : [{ id: '3', fields: { project: { id: '7' }, parent: { id: '4', fields: { summary: 'Tools', issuetype: { name: 'Initiative' } } } } }] }
  })
  expect(calls).toHaveLength(2)
  expect(result.get('1')).toMatchObject({ ready: ago(3), created: ago(90), priority: 'High', epic: { id: '3' }, initiative: { id: '4' } })
  expect(result.get('2')?.ready).toBeUndefined()
})
