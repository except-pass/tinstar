import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { relayFrame } from '../../../../event-publisher/jetstream.js'
import { normalizeIncomingEvent } from '../normalize'
import { EventerDeliveryDispatcher } from '../delivery'
import { EventerStore } from '../store'

it('keeps urgent Jira matches immediate and durably combines ordinary inbox matches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notice-test-'))
  const source = { provider: 'jira', source_id: 'jira:demo', site: 'https://example.invalid', home_path: null }
  const publisher = { recipients: { fern: ['Fern'], oak: ['Oak'] }, alwaysAtOnce: ['Lead*'],
    signingAccountId: 'writer', until: '2030-01-01T12:20:00Z' }
  const settings = { routes: ['fern'], until: publisher.until }
  let now = Date.parse('2030-01-01T12:00:01Z')
  const options = { dbPath: join(dir, 'listeners.sqlite'), now: () => now }
  let store = new EventerStore({ ...options, cardNotices: settings })
  const recipient = { kind: 'mate' as const, mate: 'fern', home: dir, target_id: 'target:fern', display_name: 'Fern' }
  const sent: string[] = []
  const requests: string[] = []
  let loseAck = false
  const drain = () => new EventerDeliveryDispatcher(store, {
    now: options.now, targetResolver: () => ({ recipient, local: true }),
    transport: {
      async sendMate(_, record) {
        if (record.message.startsWith('2 card notices')) requests.push(record.idempotency_key)
        if (loseAck) {
          loseAck = false
          return { outcome: 'lost_ack', via: 'inbox', http_status: null, receipt_id: null, error: 'Lost acknowledgment' }
        }
        sent.push(record.message)
        return { outcome: 'accepted', via: 'inbox', http_status: null, receipt_id: record.idempotency_key, error: null }
      },
      async sendWebhook() { throw new Error('Unexpected webhook') },
    },
  }).drainDue()
  let sequence = 0
  function add(type: string, after: string, caller = 'Oak', once = false, malformed = false) {
    const id = 'sample-' + ++sequence
    const event_type = 'ticket.' + type
    const subject = { type: 'ticket', id: 'demo' }
    const observed_at = new Date(now).toISOString()
    const frame = relayFrame(null, { eventTypes: new Set([event_type]), cardNotices: publisher }, {
      schema: 'event-publisher.event.v1', event_id: id, event_type, source, subject, observed_at, jiraCaller: caller,
      change: { before: 'Open', after }, evidence: { source_reference: {
        issue_key: 'DEMO-1', issue_id: id, comment_author_id: 'writer',
      } },
    }, now)
    const wire = JSON.parse(JSON.stringify(frame))
    if (type === 'comment.created') {
      expect(JSON.stringify(wire)).not.toContain('writer')
      expect(JSON.stringify(wire)).not.toContain('via Tin Star')
      expect(JSON.stringify(wire)).not.toContain('Lead A')
    }
    if (malformed) wire.card_notice = { rules: { fern: 'invalid' } }
    const fact = normalizeIncomingEvent(wire.topic, wire, observed_at)
    if (fact?.kind !== 'fact') throw new Error('Relay fact rejected')
    store.registerWatch({
      operation_id: id, label: id, condition: { type: 'next_occurrence', family: 'jira', event_type, filters: [{ field: 'issue_id', op: 'eq', value: id }] },
      lifetime: { kind: once ? 'once' : 'until_cancelled' }, action: { kind: 'wake_me', target_id: recipient.target_id, message: id },
      caller: { id: 'Fern', kind: 'mate', verification: 'proven' }, target: { recipient },
    }, now)
    const result = store.ingestFact(fact, now)
    expect(result.deliveries).toHaveLength(1)
    expect(result.entry?.event).not.toHaveProperty('card_notice')
  }
  try {
    add('comment.created', 'Update\nRecorded via Tin Star (Lead A)')
    add('comment.created', 'Unsigned')
    add('actor.waiting', 'Fern')
    add('owner.changed', 'Fern')
    add('created', 'Fern')
    add('comment.created', 'Question?\nRecorded via Tin Star (Oak)')
    add('status.changed', 'Active', 'Fern')
    add('status.changed', 'Active')
    add('comment.created', 'Update\nRecorded via Tin Star (Oak)')
    await drain()
    expect(JSON.stringify(store.getSnapshot(now))).not.toContain('card_notice')
    expect([...sent].sort()).toEqual(['sample-1', 'sample-2', 'sample-3', 'sample-4', 'sample-5', 'sample-6'])
    store.close()
    store = new EventerStore({ ...options, cardNotices: settings })
    now = Date.parse('2030-01-01T12:14:59.999Z')
    await drain()
    expect(sent).toHaveLength(6)
    now = Date.parse('2030-01-01T12:15:00Z')
    loseAck = true
    await drain()
    expect(requests).toHaveLength(1)
    store.close()
    store = new EventerStore({ ...options, cardNotices: settings })
    now += 60_000
    await drain()
    expect(requests).toEqual([requests[0], requests[0]])
    await drain()
    expect(sent).toHaveLength(7)
    expect(sent[6]).toMatch(/^2 card notices of the last 15 minutes/)
    expect(sent[6]).toContain('Open → Active · Oak')
    expect(sent[6]).toContain('comment · Oak')
    expect(sent[6]?.split('/browse/')).toHaveLength(2)
    add('status.changed', 'Review')
    await drain()
    expect(sent).toHaveLength(7)
    now = Date.parse(settings.until)
    await drain()
    expect(sent[7]).toMatch(/^1 card notices/)
    add('status.changed', 'Done')
    await drain()
    expect(sent[8]).toBe('sample-11')
    now = Date.parse('2030-01-01T12:21:00Z')
    settings.until = publisher.until = '2030-01-01T13:00:00Z'
    add('status.changed', 'Queued')
    await drain()
    expect(sent).toHaveLength(9)
    store.close()
    store = new EventerStore(options)
    await drain()
    expect(sent[9]).toMatch(/^1 card notices/)
    add('status.changed', 'Active', 'Fern')
    await drain()
    expect(sent[10]).toBe('sample-13')
    store.close()
    store = new EventerStore({ ...options, cardNotices: settings })
    add('status.changed', 'Open', 'Fern', true)
    add('comment.created', 'Update\nRecorded via Tin Star (Oak)', 'Oak', true)
    add('status.changed', 'Review', 'Oak', false, true)
    await drain()
    expect(sent.slice(11).sort()).toEqual(['sample-14', 'sample-15', 'sample-16'])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps relay decisions out of webhook requests and history', async () => {
  const until = '2030-01-01T12:00:00Z'
  const observed_at = '2030-01-01T11:15:00Z'
  const now = Date.parse(observed_at)
  const event_type = 'ticket.comment.created'
  const cardNotices = { recipients: { fern: ['Fern'], oak: ['Oak'] }, signingAccountId: 'writer', alwaysAtOnce: [], until }
  const frame = relayFrame(null, { eventTypes: new Set([event_type]), cardNotices }, {
    schema: 'event-publisher.event.v1', event_id: 'example', event_type, observed_at,
    source: { provider: 'jira', site: 'https://example.invalid' }, subject: { type: 'ticket', id: 'demo' },
    change: { after: 'Private detail\nRecorded via Tin Star (Oak)' },
    evidence: { source_reference: { issue_key: 'DEMO-1', comment_author_id: 'writer' } },
  }, now)
  const wire = JSON.parse(JSON.stringify(frame))
  expect(wire.card_notice.rules).toEqual({ fern: 'held', oak: 'self' })
  expect(JSON.stringify(wire)).not.toMatch(/Private detail|writer/)
  const fact = normalizeIncomingEvent(wire.topic, wire, observed_at)
  if (fact?.kind !== 'fact') throw new Error('Relay fact rejected')
  const store = new EventerStore({ dbPath: ':memory:', cardNotices: { routes: ['fern'], until }, now: () => now })
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  try {
    store.registerWatch({
      operation_id: 'web', label: 'Web', condition: { type: 'next_occurrence', family: 'jira', event_type, filters: [] },
      lifetime: { kind: 'until_cancelled' }, action: { kind: 'webhook', target_id: 'fern', message: 'Update' },
      caller: { id: 'Fern', kind: 'mate', verification: 'proven' },
      target: { recipient: { kind: 'endpoint', target_id: 'fern', endpoint_id: 'fern', display_name: 'Web', url: 'https://example.invalid' } },
    }, now)
    store.ingestFact(fact, now)
    await new EventerDeliveryDispatcher(store, { now: () => now }).drainDue()
    expect(post).toHaveBeenCalledOnce()
    expect(post.mock.calls[0]?.[1]?.body).not.toMatch(/card_notice|Oak|Private detail/)
    expect(JSON.stringify(store.getSnapshot(now))).not.toMatch(/card_notice|Oak|Private detail/)
  } finally {
    post.mockRestore()
    store.close()
  }
})
