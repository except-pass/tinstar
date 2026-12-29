import { describe, expect, it } from 'vitest'
import { fixtureHomes, fixtureSources } from '../../test-fixtures/reconciliation/scenes'
import { tswSnapshot } from '../server/reconciliation/tswSnapshot'
import { collectTswEvents } from './tswStatusEvents'

describe('tswStatusEvents spawn_gen guard', () => {
  it('ignores workers without spawn_gen while emitting status events for sibling confirmed workers', () => {
    const now = Date.parse('2026-11-10T15:00:00Z')
    const sources = fixtureSources({ now })
    const home = sources.fleet[1]!
    home.source.label = 'fixture'
    const base = home.observation.data!.tasks[0]!
    const confirmed = {
      ...structuredClone(base),
      id: 'confirmed-task',
      identity: { fm_home: fixtureHomes[1]!, task_id: 'confirmed-task', spawn_gen: 's1797900000.1001.1' },
      ...tswSnapshot({ body_lines: ['card: TSW-900001'] }, 'task.backlog.body_lines', 'off'),
    }
    const unstartedActive = {
      ...structuredClone(base),
      id: 'unstarted-active',
      spawn_gen: null,
      identity: { fm_home: fixtureHomes[1]!, task_id: 'unstarted-active', spawn_gen: null },
      ...tswSnapshot({ body_lines: ['card: TSW-900002'] }, 'task.backlog.body_lines', 'off'),
    }
    const unstartedReview = {
      ...structuredClone(base),
      id: 'unstarted-review',
      spawn_gen: null,
      identity: { fm_home: fixtureHomes[1]!, task_id: 'unstarted-review', spawn_gen: null },
      pr: { url: 'https://github.com/example/repo/pull/42', source: 'task.pr', head: 'abc1234' },
      current_state: { ...base.current_state, state: 'done', detail: 'checks green: PR ready for review', freshness: 'fresh' },
      ...tswSnapshot({ body_lines: ['card: TSW-900003'] }, 'task.backlog.body_lines', 'off'),
    }
    home.observation.data!.tasks = [confirmed, unstartedActive, unstartedReview]
    home.observation.data!.backlog = []

    const { events, findings } = collectTswEvents([home], now)
    expect([...events.keys()]).toEqual(['TSW-900001'])
    expect(events.get('TSW-900001')?.[0]?.[0]).toMatchObject({ target: 'In Progress', task: 'confirmed-task' })
    expect(findings).toEqual([])
  })
})
