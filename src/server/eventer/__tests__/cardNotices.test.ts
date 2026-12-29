import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Journal } from '../../../../event-publisher/journal.js'
import { EventerDeliveryDispatcher } from '../delivery'
import { EventerStore } from '../store'

it('keeps urgent Jira matches immediate and durably combines ordinary inbox matches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notice-test-'))
  const journalPath = join(dir, 'journal.sqlite')
  const journal = new Journal(journalPath)
  const source = { provider: 'jira', source_id: 'jira:demo', site: 'https://example.invalid', home_path: null }
  journal.registerSources([source])
  const settings = { recipients: { fern: ['Fern'], oak: ['Oak'] }, alwaysAtOnce: ['Lead*'],
    signingAccountId: 'writer', until: '2030-01-01T12:20:00Z' }
  let now = Date.parse('2030-01-01T11:30:00Z')
  const options = { dbPath: join(dir, 'listeners.sqlite'), journalPath, now: () => now }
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
  function add(type: string, after: string, caller = 'Oak') {
    const id = 'sample-' + ++sequence
    const event_type = 'ticket.' + type
    const subject = { type: 'ticket', id: 'demo' }
    const observed_at = new Date(now).toISOString()
    journal.recordJiraDelivery(source.source_id, id, {
      native: id, observedAt: observed_at, reason: undefined, unrouted: 0,
      events: [{ event_type, source, subject, observed_at, jiraCaller: caller,
        change: { before: 'Open', after }, evidence: { source_reference: { issue_key: 'DEMO-1', comment_author_id: 'writer' } } }],
    })
    const event_id = journal.events({ after: sequence - 1 })[0].event_id
    store.registerWatch({
      operation_id: id, label: id, condition: { type: 'next_occurrence', family: 'jira', event_type, filters: [] },
      lifetime: { kind: 'once' }, action: { kind: 'wake_me', target_id: recipient.target_id, message: id },
      caller: { id: 'Fern', kind: 'mate', verification: 'proven' }, target: { recipient },
    }, now)
    store.ingestFact({ kind: 'fact', event_id, source_id: source.source_id, environment: 'prod', family: 'jira',
      event_type, subject, observed_at, occurred_at: null, timing_honesty: 'observed_only', summary: id, evidence_pointer: null }, now)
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
    expect([...sent].sort()).toEqual(['sample-1', 'sample-2', 'sample-3', 'sample-4', 'sample-5', 'sample-6'])
    store.close()
    store = new EventerStore({ ...options, cardNotices: settings })
    now = Date.parse('2030-01-01T12:00:00Z')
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
    expect(sent[6]).toMatch(/^2 card notices of the last hour/)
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
    settings.until = '2030-01-01T13:00:00Z'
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
  } finally {
    store.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
