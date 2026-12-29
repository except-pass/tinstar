import { expect, it } from 'vitest'
import { executiveReportFixture as report, fixtureTasks } from '../executiveReportFixture'

it('accounts for every eligible sample once across the report', () => {
  const ids: string[] = []
  for (const group of report.initiatives) {
    const tasks = group.epics.flatMap(epic => epic.tasks)
    ids.push(...tasks.map(task => task.id))
    expect(group.metrics.total).toBe(tasks.length)
    for (const [bucket, count] of Object.entries(group.metrics.counts)) {
      expect(tasks.filter(task => task.bucket === bucket)).toHaveLength(count)
    }
  }
  const { noEpic, epics, openCount } = report.ungrouped!
  const open = [...noEpic, ...epics.flatMap(epic => epic.tasks)]
  expect(open).toHaveLength(openCount)
  ids.push(...open.map(task => task.id))
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids.sort()).toEqual(fixtureTasks.filter(task => task.status !== 'Canceled').map(task => task.id).sort())
  expect(new Set(fixtureTasks.map(task => task.status)).size).toBe(11)
})
