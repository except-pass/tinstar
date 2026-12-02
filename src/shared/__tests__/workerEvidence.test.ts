import { describe, expect, it } from 'vitest'
import { fixtureScene } from '../../../test-fixtures/reconciliation/scenes'
import { hasCurrentExecution, hasRunningExecution } from '../workerEvidence'

const now = Date.parse('2026-11-09T21:00:00Z')
const scene = fixtureScene({ now })
const worker = scene.executions.find(worker => worker.identity.task_id === 'linked-worker')!
const observation = worker.observation
const qualifies = (task: typeof worker.source) => hasCurrentExecution(task, now, observation)

function pausedTask() {
  const task = structuredClone(worker.source)
  task.current_state = { state: 'unknown', source: 'pane', detail: 'harness state unavailable', observed_at: new Date(now).toISOString(), freshness: 'fresh' }
  task.endpoint = { exists: true, agent_alive: 'not_checked', status: 'not_checked', observed_at: new Date(now).toISOString(), freshness: 'fresh' }
  task.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T21:15Z'
  task.last_event = { state: 'paused', note: 'running test suite until 2026-11-09T21:15Z', raw: null, age_seconds: 10 }
  return task
}

describe('hasCurrentExecution declared paused wait', () => {
  it('accepts a paused status event with a future UTC until timestamp and tolerates seconds', () => {
    const minutesOnly = pausedTask()
    expect(qualifies(minutesOnly)).toBe(true)
    expect(hasRunningExecution(minutesOnly, now)).toBe(false)

    const withSeconds = pausedTask()
    withSeconds.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T21:15:30Z. '
    expect(qualifies(withSeconds)).toBe(true)

    const rawOnly = pausedTask()
    rawOnly.last_event.raw = rawOnly.lastEventText
    rawOnly.lastEventText = null
    expect(qualifies(rawOnly)).toBe(true)
  })

  it('requires a current published raw status line', () => {
    const structuredOnly = pausedTask()
    structuredOnly.lastEventText = null
    structuredOnly.last_event.raw = null
    expect(qualifies(structuredOnly)).toBe(false)

    const superseded = pausedTask()
    superseded.last_event.raw = 'working: resumed'
    expect(qualifies(superseded)).toBe(false)
    superseded.last_event.raw = null
    superseded.last_event.state = 'working'
    expect(qualifies(superseded)).toBe(false)
  })

  it('uses the renewed raw pause even when the hint still has the expired deadline', () => {
    const task = pausedTask()
    task.last_event.raw = task.lastEventText
    task.lastEventText = 'paused: running test suite until 2026-11-09T20:59Z'
    expect(qualifies(task)).toBe(true)
  })

  it('rejects past, equal, missing, or invalid until timestamps', () => {
    const past = pausedTask()
    past.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T20:59Z'
    expect(qualifies(past)).toBe(false)

    const equal = pausedTask()
    equal.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T21:00Z'
    expect(qualifies(equal)).toBe(false)

    const missing = pausedTask()
    missing.lastEventText = 'paused [at=1794258000]: waiting on CI'
    missing.last_event.raw = missing.lastEventText
    missing.last_event.note = 'waiting on CI'
    expect(qualifies(missing)).toBe(false)

    const invalidDate = pausedTask()
    invalidDate.lastEventText = 'paused [at=1794258000]: running test suite until 2026-02-30T21:15Z'
    expect(qualifies(invalidDate)).toBe(false)
  })

  it.each(['blocked', 'needs-decision', 'done', 'working', 'pausedness'] as const)(
    'rejects non-paused status verb %s even with a future until timestamp', verb => {
      const task = pausedTask()
      task.lastEventText = `${verb} [at=1794258000]: waiting until 2026-11-09T21:15Z`
      task.last_event = { state: verb, note: 'waiting until 2026-11-09T21:15Z', raw: task.lastEventText, age_seconds: 10 }
      expect(qualifies(task)).toBe(false)
    },
  )

  it.each(['; compare tomorrow', ' until the suite completes', ' and until 2026-11-09T21:30Z'])(
    'rejects extra text or clauses after the deadline (%s)', suffix => {
      const task = pausedTask()
      task.lastEventText += suffix
      expect(qualifies(task)).toBe(false)
    },
  )

  it('requires a standalone until clause even when the command name contains until', () => {
    const task = pausedTask()
    task.lastEventText = 'paused: running ./run-until 2026-11-09T21:15Z'
    expect(qualifies(task)).toBe(false)
    task.lastEventText = 'paused: running ./run-until until 2026-11-09T21:15Z'
    expect(qualifies(task)).toBe(true)
  })

  it('requires a fresh complete home observation', () => {
    const task = pausedTask()
    expect(hasCurrentExecution(task, now, { ...observation, coverage: 'partial' })).toBe(false)
    expect(hasCurrentExecution(task, now, { ...observation, expiresAt: new Date(now).toISOString() })).toBe(false)
  })

  it.each([
    { exists: null, agent_alive: null, status: null },
    { exists: false, agent_alive: 'alive', status: 'live' },
    { exists: true, agent_alive: 'dead', status: 'live' },
    { exists: true, agent_alive: 'alive', status: 'dead' },
  ])('rejects an unconfirmed or dead endpoint ($exists / $agent_alive / $status)', endpoint => {
    const task = pausedTask()
    task.endpoint = { ...task.endpoint, ...endpoint }
    expect(qualifies(task)).toBe(false)
  })

  it('rejects secondmate rows even with a future paused until wait', () => {
    const task = pausedTask()
    task.kind = 'secondmate'
    expect(qualifies(task)).toBe(false)
  })
})
