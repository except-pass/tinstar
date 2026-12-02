import { describe, expect, it } from 'vitest'
import { fixtureScene } from '../../../test-fixtures/reconciliation/scenes'
import { hasCurrentExecution, hasRunningExecution } from '../workerEvidence'

const now = Date.parse('2026-11-09T21:00:00Z')

function pausedTask() {
  const scene = fixtureScene({ now })
  const task = structuredClone(scene.executions.find(worker => worker.identity.task_id === 'linked-worker')!.source)
  task.current_state = { state: 'unknown', source: 'pane', detail: 'harness state unavailable', observed_at: new Date(now).toISOString(), freshness: 'fresh' }
  task.endpoint = { exists: true, agent_alive: 'not_checked', status: 'not_checked', observed_at: new Date(now).toISOString(), freshness: 'fresh' }
  task.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T21:15Z'
  task.last_event = { state: 'paused', note: 'running test suite until 2026-11-09T21:15Z', raw: task.lastEventText, age_seconds: 10 }
  return task
}

describe('hasCurrentExecution declared paused wait', () => {
  it('accepts a paused status event with a future UTC until timestamp and tolerates seconds', () => {
    const minutesOnly = pausedTask()
    expect(hasCurrentExecution(minutesOnly, now)).toBe(true)
    expect(hasRunningExecution(minutesOnly, now)).toBe(false)

    const withSeconds = pausedTask()
    withSeconds.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T21:15:30Z'
    expect(hasCurrentExecution(withSeconds, now)).toBe(true)

    const structuredOnly = pausedTask()
    structuredOnly.lastEventText = null
    structuredOnly.last_event.raw = null
    expect(hasCurrentExecution(structuredOnly, now)).toBe(true)
  })

  it('rejects past, equal, missing, or invalid until timestamps', () => {
    const past = pausedTask()
    past.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T20:59Z'
    expect(hasCurrentExecution(past, now)).toBe(false)

    const equal = pausedTask()
    equal.lastEventText = 'paused [at=1794258000]: running test suite until 2026-11-09T21:00Z'
    expect(hasCurrentExecution(equal, now)).toBe(false)

    const missing = pausedTask()
    missing.lastEventText = 'paused [at=1794258000]: waiting on CI'
    missing.last_event.raw = missing.lastEventText
    missing.last_event.note = 'waiting on CI'
    expect(hasCurrentExecution(missing, now)).toBe(false)

    const invalidDate = pausedTask()
    invalidDate.lastEventText = 'paused [at=1794258000]: running test suite until 2026-02-30T21:15Z'
    expect(hasCurrentExecution(invalidDate, now)).toBe(false)
  })

  it.each(['blocked', 'needs-decision', 'done', 'working', 'pausedness'] as const)(
    'rejects non-paused status verb %s even with a future until timestamp', verb => {
      const task = pausedTask()
      task.lastEventText = `${verb} [at=1794258000]: waiting until 2026-11-09T21:15Z`
      task.last_event = { state: verb, note: 'waiting until 2026-11-09T21:15Z', raw: task.lastEventText, age_seconds: 10 }
      expect(hasCurrentExecution(task, now)).toBe(false)
    },
  )

  it.each([
    { exists: false, agent_alive: 'alive', status: 'live' },
    { exists: true, agent_alive: 'dead', status: 'live' },
    { exists: true, agent_alive: 'alive', status: 'dead' },
  ])('rejects a dead endpoint ($exists / $agent_alive / $status)', endpoint => {
    const task = pausedTask()
    task.endpoint = { ...task.endpoint, ...endpoint }
    expect(hasCurrentExecution(task, now)).toBe(false)
  })

  it('rejects secondmate rows even with a future paused until wait', () => {
    const task = pausedTask()
    task.kind = 'secondmate'
    expect(hasCurrentExecution(task, now)).toBe(false)
  })
})
