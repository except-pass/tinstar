import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { expectedSnipTime } from '../snipProgress'
import { TinsnipsStore } from '../store'

const at = (minute: number) => new Date(minute * 60_000).toISOString()

it('uses only the five latest successful completions across makes and remakes', () => {
  const store = new TinsnipsStore(':memory:')
  try {
    const db = store.db
    const estimate = () => expectedSnipTime(db, at(100))
    const make = (end: number, duration: number) => db.prepare(`
      INSERT INTO snip_requests(card_key, review_cycle_id, result_version, operation_id, requested_at, state, ready_at)
      VALUES ('card', 'cycle', ?, ?, ?, 'ready', ?)`).run(String(end), String(end), at(end - duration), at(end))
    const remake = (end: number, duration: number, state: 'ready' | 'failed') => {
      const insert = db.prepare(`INSERT INTO snip_feedback_events
        (event_id, feedback_id, at, actor, subject_type, subject_id, card_key, kind, payload, schema_version)
        VALUES (?, 'feedback', ?, 'owner', 'summary', 'version', 'card', 'remake', ?, 1)`)
      insert.run(String(end), at(end - duration), JSON.stringify({ state: 'requested' }))
      insert.run('remake:' + end, at(end), JSON.stringify({ state }))
    }
    expect(estimate()).toBeUndefined()
    const placement = (end: number, answered: boolean) => {
      db.prepare('INSERT OR IGNORE INTO snip_history(operation_id, requested_at) VALUES (?, ?)').run(String(end), at(10))
      db.prepare('INSERT INTO placement_history(payload) VALUES (?)').run(JSON.stringify({
        at: at(end), payload: { request: String(end), final: { placement: { snip_requested: answered } } },
      }))
    }
    placement(95, false)
    expect(estimate()).toBeUndefined()
    placement(30, true)
    expect(estimate()).toBe(at(120))
    make(30, 20)
    expect(estimate()).toBe(at(120))
    remake(40, 2, 'ready')
    expect(estimate()).toBe(at(111))
    make(50, 7)
    make(60, 4)
    remake(70, 3, 'ready')
    make(80, 9)
    expect(estimate()).toBe(at(104))
    remake(90, 30, 'failed')
    expect(estimate()).toBe(at(104))
  } finally { store.close() }
})

it('opens an older store without inventing completion times or losing rows', () => {
  const root = mkdtempSync(join(tmpdir(), 'snip-progress-'))
  const path = join(root, 'store.sqlite')
  let store = new TinsnipsStore(path)
  try {
    store.saveSnipRequest({
      card_key: 'card', review_cycle_id: 'cycle', result_version: 'version', operation_id: 'original',
      requested_at: at(1), state: 'ready',
    })
    for (const column of ['ready_at', 'expected_at', 'step']) {
      store.db.exec(`ALTER TABLE snip_requests DROP COLUMN ${column}`)
    }
    store.close()
    store = new TinsnipsStore(path)
    expect(store.snipRequestByOperation('original')).toMatchObject({ state: 'ready', requested_at: at(1) })
    expect(expectedSnipTime(store.db, at(20))).toBeUndefined()
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
