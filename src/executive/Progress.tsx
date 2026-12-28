import { dayCount } from '../shared/executiveViews'
import type { ReportBucket, ReportMetrics } from '../shared/executiveReport'

export const labels: Record<ReportBucket, string> = {
  done: 'Done', review: 'Review', inProgress: 'In Progress', notStarted: 'Not Started',
}
export const buckets = Object.keys(labels) as ReportBucket[]

export function count(n: number, noun: string) {
  return n + ' ' + noun + (n === 1 ? '' : 's')
}

export function displayDate(date: string, year = true) {
  return new Date(date).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: year ? 'numeric' : undefined,
    timeZone: date.length === 10 ? 'UTC' : 'America/New_York',
  })
}

export function Stack({ metrics }: { metrics: ReportMetrics }) {
  if (!metrics.total) return <span>No tasks</span>
  const summary = buckets.map(key => metrics.counts[key] + ' ' + labels[key]).join(', ')
  return <span className="ex-stack" role="img" aria-label={summary} title={summary}>
    {buckets.map(key => <span key={key} data-color={key} style={{ width: metrics.counts[key] * 100 / metrics.total + '%' }} />)}
  </span>
}

export function Legend({ metrics, select, active }: {
  metrics: ReportMetrics
  select?: (bucket: ReportBucket) => void
  active?: ReportBucket
}) {
  return <span className="ex-legend">{buckets.map(key =>
    <button key={key} disabled={!select} aria-pressed={active === key} onClick={() => select?.(key)}>
      <i data-color={key} /><b>{metrics.counts[key]}</b> {labels[key]}
    </button>)}</span>
}

export function weekLabel(days: ReportMetrics['days']) {
  const first = days[0]!.date
  const last = days[6]!.date
  return displayDate(first, false) + '–' + (first.slice(0, 7) === last.slice(0, 7) ? Number(last.slice(-2)) : displayDate(last, false))
}

export function Weeks({ metrics, select, active }: {
  metrics: ReportMetrics
  select?: (week: number) => void
  active?: number
}) {
  const { days, previous, latest, delta } = metrics
  const peak = Math.max(1, ...days.map(day => dayCount(day)))
  return <section className="ex-trend" aria-label="Tasks completed in the last two weeks">
    <div><strong>{latest}</strong> Done in 7 days <small>{delta > 0 && '+'}{delta} vs prior week</small></div>
    <div>{[previous, latest].map((total, index) => {
      const week = days.slice(index * 7, index * 7 + 7)
      const label = weekLabel(week)
      const daily = week.map(day => displayDate(day.date, false) + ' · ' + dayCount(day) + ' done')
      return <button key={index} disabled={!select} onClick={() => select?.(index)} aria-pressed={active === index}
        aria-label={`Show ${count(total, 'task')} completed ${label}. ${daily.join('. ')}`}>
        <span className="ex-days">{week.map((day, i) =>
          <span key={day.date} title={daily[i]} style={{ height: dayCount(day) * 100 / peak + '%', opacity: dayCount(day) ? 1 : 0.36 }} />)}</span>
        <span>{label} <b>{total}</b></span>
      </button>
    })}</div>
    {metrics.historyIncomplete && <small>Incomplete completion history</small>}
  </section>
}
