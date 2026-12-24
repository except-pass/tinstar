import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventerService } from '../service'
import { normalizeIncomingEvent } from '../normalize'
import type { CardWaitAdapter } from '../types'

const req = createRequire(import.meta.url)
const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite')
const { Journal } = req('../../../../event-publisher/journal.js') as {
  Journal: new (path: string) => {
    registerSources(sources: Array<{ provider: string; source_id: string; home_path: string | null }>): void
    recordJiraDelivery(sourceId: string, deliveryId: string, input: Record<string, unknown>): void
    registerRelay(config: { name: string; stream: string }): number
    events(): Array<Record<string, unknown>>
    close(): void
  }
}
const { publishPage, factTopic } = req('../../../../event-publisher/jetstream.js') as {
  publishPage(journal: unknown, config: unknown, js: unknown, sequence: number, signal: AbortSignal): Promise<number>
  factTopic(event: unknown): string
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function makeService(dir: string, now: () => number = () => T0, extra: Record<string, unknown> = {}) {
  return new EventerService({
    dbPath: join(dir, 'eventer.sqlite'),
    requireWaitRegistration: false,
    retention: { maxEvents: 100, maxDeltas: 500, maxAgeMs: 86_400_000, processedRetentionMs: 86_400_000, closedWatchRetentionMs: 86_400_000 },
    targets: [],
    delivery: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 1000, timeoutMs: 1000 },
    ...extra,
  }, { configRoot: dir, now })
}

function withDb(dir: string, sql: string) {
  const db = new DatabaseSync(join(dir, 'eventer.sqlite'))
  db.exec(sql)
  db.close()
}

const cardWaitAdapter: CardWaitAdapter = {
  readPreWaitCard: async () => ({ card_id: '1', issue_id: '1', card_key: 'WORK-1', status: 'In Progress', owner: 'mate-alpha', blocker: null, native_blocker_count: 0, wait_generation: null, block_offered: true, matches_requested_wait: false, card_view: {} }),
  isOwnerAnotherHome: () => false,
  writeConditionalBlockWait: async () => ({ outcome: 'saved', code: 'confirmed', wait_generation: '1', card_key: 'WORK-1', owner: 'mate-alpha', card: {} }),
  readBackCardWait: async () => ({ status: 'confirmed', wait_generation: '1', card_key: 'WORK-1', owner: 'mate-alpha', card: {} }),
  recheckCardWait: async () => ({ status: 'mismatch', reason: 'unused' }),
  resolveCardWait: async () => ({ status: 'kept_waiting', receipt_id: 'r', summary: 'unused' }),
}

const caller = {
  id: 'mate-alpha',
  kind: 'mate' as const,
  verification: 'proven' as const,
  mate: 'mate-alpha',
  home: '/tmp/mate-alpha',
}

function createArgs(operation_id: string, event_type: string) {
  return {
    action: 'create' as const,
    operation_id,
    label: operation_id,
    condition: { type: 'next_occurrence' as const, family: 'jira' as const, event_type, filters: [] },
    lifetime: { kind: 'once' as const },
    watch_action: { kind: 'wake_me' as const, message: 'Resume' },
  }
}

describe('Eventer listener type warning and comment notices', () => {
  it('warns until a named type has arrived or is a published type', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-type-warning-'))
    dirs.push(dir)
    let service = makeService(dir)
    try {
      const unknown = await service.subscriptionsTool(createArgs('op-unknown', 'ticket.note.invented'), caller)
      expect(unknown).toMatchObject({
        ok: true,
        status: 'armed',
        warning: 'No event of this type has reached the Eventer yet, so this wake-up may never fire: ticket.note.invented',
      })

      const catalog = await service.subscriptionsTool(createArgs('op-catalog', 'ticket.created'), caller)
      expect(catalog).toMatchObject({
        ok: true,
        status: 'armed',
        warning: 'No event of this type has reached the Eventer yet, so this wake-up may never fire: ticket.created',
      })

      const discoveredBefore = service.eventsTool({ action: 'discover', family: 'jira' })
      expect(discoveredBefore).toMatchObject({
        ok: true,
        families: [{ event_types: expect.arrayContaining(['ticket.created', 'ticket.comment.created']) }],
      })
      expect((discoveredBefore as { families: Array<{ last_seen_at: Record<string, string | null> }> }).families[0]!.last_seen_at['ticket.created']).toBeNull()

      service.store.ingestFact({
        kind: 'fact', event_id: 'created-1', source_id: 'jira:example', environment: 'prod', family: 'jira',
        event_type: 'ticket.created', subject: { type: 'ticket', id: 'jira:ticket:test:1' },
        observed_at: iso(T0), occurred_at: iso(T0), timing_honesty: 'source_occurred',
        summary: 'ticket.created', evidence_pointer: null, fields: { issue_id: '1' },
      }, T0)

      const afterArrival = await service.subscriptionsTool(createArgs('op-arrived', 'ticket.created'), caller)
      expect(afterArrival).toMatchObject({ ok: true, status: 'armed' })
      expect(afterArrival).not.toHaveProperty('warning')
      expect(service.store.lastSeenAt('ticket.created')).toBe(iso(T0))

      service.stop()
      service = makeService(dir)
      expect(service.store.lastSeenAt('ticket.created')).toBe(iso(T0))
      const afterRestart = await service.subscriptionsTool(createArgs('op-restart', 'ticket.created'), caller)
      expect(afterRestart).toMatchObject({ ok: true, status: 'armed' })
      expect(afterRestart).not.toHaveProperty('warning')

      service.stop()
      withDb(dir, 'DELETE FROM eventer_seen_types')
      service = makeService(dir)
      expect(service.store.lastSeenAt('ticket.created')).toBe(iso(T0))

      service.stop()
      withDb(dir, 'DELETE FROM eventer_history')
      service = makeService(dir)
      expect(service.store.lastSeenAt('ticket.created')).toBe(iso(T0))

      service.store.registerPublisher({
        name: 'mate.alpha.example',
        version: 1,
        event_type: 'mate.alpha.example.v1',
        family: 'team',
        fields: { n: 'number' },
      })
      const published = await service.subscriptionsTool(createArgs('op-published', 'mate.alpha.example.v1'), caller)
      expect(published).toMatchObject({ ok: true, status: 'armed' })
      expect(published).not.toHaveProperty('warning')
    } finally {
      service.stop()
    }
  })

  it('fires once from a relayed comment notice and stores no comment text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-comment-notice-'))
    dirs.push(dir)
    const journal = new Journal(join(dir, 'journal.sqlite'))
    const service = makeService(dir)
    const commentText = 'example comment text'
    const authorId = 'author-account-1'
    try {
      const source = { provider: 'jira', source_id: 'jira:cloud:test:project:123' }
      journal.registerSources([{ ...source, home_path: null }])
      journal.recordJiraDelivery(source.source_id, 'note-1', {
        native: 'note-1',
        observedAt: iso(T0),
        events: [{
          schema: 'event-publisher.event.v1',
          event_id: 'comment-1',
          event_type: 'ticket.comment.created',
          source,
          subject: { type: 'ticket', id: 'jira:ticket:test:456' },
          observed_at: iso(T0),
          occurred_at: iso(T0),
          change: { field: 'comment', after: commentText },
          evidence: {
            source_reference: {
              issue_id: '456', issue_key: 'WORK-456', comment_id: 'c-9',
              comment_author_id: authorId, account_id: 'actor-account-1',
            },
          },
        }],
      })
      const relay = { name: 'facts', stream: 'TEST_FACTS', eventTypes: new Set(['ticket.comment.created']) }
      const frames: Array<Record<string, unknown>> = []
      await publishPage(journal, relay, {
        publish: async (_topic: string, bytes: Uint8Array) => { frames.push(JSON.parse(Buffer.from(bytes).toString('utf8'))) },
      }, journal.registerRelay(relay), new AbortController().signal)
      expect(frames).toHaveLength(1)
      expect(JSON.stringify(frames[0])).not.toContain(commentText)
      expect(JSON.stringify(frames[0])).not.toContain(authorId)

      const created = await service.subscriptionsTool({
        action: 'create',
        operation_id: 'op-comment',
        label: 'Comment on 456',
        condition: {
          type: 'next_occurrence',
          family: 'jira',
          event_type: 'ticket.comment.created',
          filters: [{ field: 'issue_id', op: 'eq', value: '456' }],
        },
        lifetime: { kind: 'once' },
        watch_action: { kind: 'wake_me', message: 'Resume' },
      }, caller)
      expect(created).toMatchObject({
        ok: true,
        status: 'armed',
        warning: 'No event of this type has reached the Eventer yet, so this wake-up may never fire: ticket.comment.created',
      })

      const normalized = normalizeIncomingEvent(factTopic(frames[0]), frames[0], iso(T0))
      expect(normalized?.kind).toBe('fact')
      if (normalized?.kind !== 'fact') throw new Error('Expected a fact')
      const first = service.store.ingestFact(normalized, T0)
      const second = service.store.ingestFact(normalized, T0 + 1)
      expect(first.deliveries).toHaveLength(1)
      expect(second.duplicate).toBe(true)
      expect(second.deliveries).toHaveLength(0)
      expect(service.store.listDeliveriesForListener(String((created as { listener_id: string }).listener_id))).toHaveLength(1)

      const history = JSON.stringify(service.store.getHistory({ limit: 20 }, T0))
      expect(history).not.toContain(commentText)
      expect(history).not.toContain(authorId)
      expect(history).toContain('456')
    } finally {
      journal.close()
      service.stop()
    }
  })

  it('keeps last arrival on match, fills from live states, and warns on every wake-up path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-type-warning-more-'))
    dirs.push(dir)
    let now = T0
    const publish = { enabled: true, environments: ['prod'], sources: [] }
    let service = makeService(dir, () => now, { publish })
    service.setCardWaitAdapter(cardWaitAdapter)
    const topic = 'tinstar.state.resource.bench'
    const warn = 'No event of this type has reached the Eventer yet, so this wake-up may never fire: '
    const state = (event_id: string, at: number, topicName = topic, family: 'resource' | 'team' = 'resource') => ({
      kind: 'state' as const, event_id, source_id: 'resource:bench', environment: 'lab' as const, family,
      topic: topicName, subject: { type: 'resource', id: topicName }, observed_at: iso(at),
      fresh_until: iso(at + 60_000), revision: null, freshness: 'fresh' as const,
      state: { clean: true }, summary: 'bench clean', evidence_pointer: null,
    })
    try {
      service.store.ingestState(state('bench-1', T0), T0)
      now = T0 + 1_000
      service.store.ingestState(state('bench-2', now), now)
      now = T0 + 2_000
      await service.subscriptionsTool({
        action: 'create', operation_id: 'op-state', label: 'bench',
        condition: { type: 'current_state', topic, filters: [{ field: 'clean', op: 'eq', value: true }] },
        lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Resume' },
      }, caller)
      expect(service.store.lastSeenAt(topic)).toBe(iso(T0 + 1_000))

      service.stop()
      withDb(dir, 'DELETE FROM eventer_history; DELETE FROM eventer_seen_types')
      service = makeService(dir, () => now, { publish })
      service.setCardWaitAdapter(cardWaitAdapter)
      expect(service.store.lastSeenAt(topic)).toBe(iso(T0 + 1_000))

      const missing = await service.subscriptionsTool({
        ...createArgs('op-missing', 'ticket.note.invented'),
        condition: { type: 'missing_expected_event', family: 'jira', event_type: 'ticket.note.invented', filters: [], window_ms: 60_000, deadline_at: iso(T0 + 120_000), require_complete_coverage: true },
      }, caller)
      expect(missing).toMatchObject({ ok: true, status: 'armed' })
      expect(missing).not.toHaveProperty('warning')

      expect(await service.subscriptionsTool({
        ...createArgs('op-all', 'unused'),
        condition: { type: 'all_of', parts: [
          { kind: 'event_in_window', part_id: 'a', window_ms: 60_000, event_type: 'ticket.note.invented', filters: [] },
          { kind: 'current_truth', part_id: 'b', topic: 'tinstar.state.resource.unseen', filters: [{ field: 'clean', op: 'eq', value: true }] },
        ] },
      }, caller)).toMatchObject({ ok: true, warning: `${warn}ticket.note.invented, tinstar.state.resource.unseen` })

      const block = {
        card_id: '1', operation_id: 'op-block', actor: 'mate-alpha',
        blocker: { type: 'Event' as const, target: 'org/demo-app#71', unblocks_when: 'note arrives' },
        next_check_in: '2099-02-01',
        listener: { condition: { type: 'next_occurrence' as const, family: 'jira' as const, event_type: 'ticket.note.invented', filters: [] } },
      }
      expect(await service.blockCardWait(block, caller)).toMatchObject({ outcome: 'saved', code: 'confirmed', warning: `${warn}ticket.note.invented` })
      expect(await service.blockCardWait(block, caller)).toMatchObject({ outcome: 'saved', code: 'already-saved', warning: `${warn}ticket.note.invented` })

      service.store.registerPublisher({ name: 'mate.alpha.example', version: 1, event_type: 'mate.alpha.example.v1', family: 'team', fields: { n: 'number' } })
      service.store.ingestState({ ...state('pub-1', now, 'mate.alpha.example.v1:prod', 'team'), state: { n: 1 }, summary: 'mate.alpha.example.v1' }, now)
      const discovered = service.eventsTool({ action: 'discover' }) as { publishing: { types: Array<{ event_type: string; last_seen_at: string | null }> } }
      expect(discovered.publishing.types.find(type => type.event_type === 'mate.alpha.example.v1')?.last_seen_at).toBe(iso(now))
    } finally {
      service.stop()
    }
  })
})
