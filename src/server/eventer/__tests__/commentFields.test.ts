import { describe, expect, it } from 'vitest'
import type { EventerCondition, EventerFact, EventerListener } from '../../../shared/eventer'
import { evaluateWatch } from '../evaluator'
import { normalizeIncomingEvent } from '../normalize'
import { createInitialProgress, type StoredWatch } from '../types'

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const COMMENT_TEXT = 'invented comment body'
const AUTHOR_ID = 'author-account-1'

function commentPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'event-publisher.event.v1',
    event_id: 'evt-comment-1',
    event_type: 'ticket.comment.created',
    source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
    subject: { type: 'ticket', id: 'jira:ticket:demo:1' },
    observed_at: iso(T0),
    occurred_at: iso(T0),
    change: { field: 'comment' },
    evidence: {
      source_reference: {
        interface: 'Jira Cloud admin webhook',
        issue_id: '1',
        issue_key: 'DEMO-1',
        webhook_event: 'comment_created',
        comment_id: 'c-9',
        issue_status: 'Queued',
        comment_author_id: AUTHOR_ID,
        comment_text: COMMENT_TEXT,
      },
    },
    ...overrides,
  }
}

function makeWatch(condition: EventerCondition): StoredWatch {
  const listener: EventerListener = {
    listener_id: 'sub-comment-1',
    revision: 1,
    operation_id: 'op-comment-1',
    caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
    family: 'jira',
    label: 'One comment',
    condition,
    lifetime: { kind: 'once' },
    armed_at: iso(T0),
    status: 'armed',
    status_reason: null,
    action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Wake on match' },
    card_binding: null,
    partial_state: null,
  }
  return {
    listener,
    armed_at_ms: T0,
    armed_after_seq: 10,
    progress: createInitialProgress(),
    due_at_ms: null,
  }
}

describe('ticket.comment.created fields', () => {
  it('keeps comment_id and omits comment text and author', () => {
    const normalized = normalizeIncomingEvent('tinstar.fact.jira.ticket.demo1', commentPayload(), iso(T0))
    expect(normalized?.kind).toBe('fact')
    if (normalized?.kind !== 'fact') throw new Error('Expected a fact')
    expect(normalized.fields?.comment_id).toBe('c-9')
    expect(normalized.fields).toMatchObject({ issue_id: '1', issue_key: 'DEMO-1', comment_id: 'c-9' })
    expect(normalized.fields).not.toHaveProperty('comment_text')
    expect(normalized.fields).not.toHaveProperty('comment_author_id')
    expect(normalized.fields).not.toHaveProperty('comment')
    const serialized = JSON.stringify(normalized)
    expect(serialized).not.toContain(COMMENT_TEXT)
    expect(serialized).not.toContain(AUTHOR_ID)
  })

  it('keeps a restricted comment event without fields', () => {
    const normalized = normalizeIncomingEvent('tinstar.fact.jira.ticket.demo1', commentPayload({
      evidence: {
        source_reference: {
          issue_id: '1',
          issue_key: 'DEMO-1',
          comment_id: 'c-9',
          comment_visibility_restricted: true,
          comment_author_id: AUTHOR_ID,
          comment_text: COMMENT_TEXT,
        },
      },
    }), iso(T0))
    expect(normalized?.kind).toBe('fact')
    if (normalized?.kind !== 'fact') throw new Error('Expected a fact')
    expect(normalized.fields).toBeUndefined()
    expect(normalized.summary).toBe('DEMO-1: Restricted comment added')
    const serialized = JSON.stringify(normalized)
    expect(serialized).not.toContain(COMMENT_TEXT)
    expect(serialized).not.toContain(AUTHOR_ID)
    expect(serialized).not.toContain('c-9')
  })

  it('matches a subscription filter on comment_id to only that comment', () => {
    const watch = makeWatch({
      type: 'next_occurrence',
      family: 'jira',
      event_type: 'ticket.comment.created',
      filters: [{ field: 'comment_id', op: 'eq', value: 'c-9' }],
    })
    const matching = normalizeIncomingEvent('tinstar.fact.jira.ticket.demo1', commentPayload(), iso(T0 + 1000))
    const other = normalizeIncomingEvent('tinstar.fact.jira.ticket.demo1', commentPayload({
      event_id: 'evt-comment-2',
      evidence: {
        source_reference: {
          issue_id: '1',
          issue_key: 'DEMO-1',
          comment_id: 'c-10',
        },
      },
    }), iso(T0 + 2000))
    expect(matching?.kind).toBe('fact')
    expect(other?.kind).toBe('fact')
    if (matching?.kind !== 'fact' || other?.kind !== 'fact') throw new Error('Expected facts')

    const miss = evaluateWatch(watch, {
      kind: 'fact',
      event: other as EventerFact,
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 2000)
    expect(miss.reservation).toBeNull()
    expect(miss.outcome?.result).toBe('no_match')

    const hit = evaluateWatch(watch, {
      kind: 'fact',
      event: matching as EventerFact,
      sequence: 12,
      currentStates: new Map(),
    }, T0 + 1000)
    expect(hit.nextStatus).toBe('matched')
    expect(hit.reservation?.cause).toBe('match')
    expect(hit.reservation?.matchEventId).toBe('evt-comment-1')
  })
})
