import { navigateReview } from './links'
import { useEffect, useState } from 'react'
import { apiFetch } from '../../apiClient'
import { feedbackCategories, type FeedbackSubject } from '../../shared/snipFeedback'
import { TINSNIPS_API_BASE } from '../../shared/tinsnipsApi'
import type { quality } from '../../server/tinsnips/quality'
import { Feedback, VersionContent } from './Feedback'
import './quality.css'

type Stats = ReturnType<typeof quality>
type History = { history: FeedbackSubject[]; clips: Record<string, number> }

function useData<T>(path: string) {
  const [result, setResult] = useState<{ path: string; data?: T }>()
  useEffect(() => {
    const controller = new AbortController()
    apiFetch(TINSNIPS_API_BASE + path, { headers: { 'X-Tinstar-UI': '1' }, signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error()
        const { data } = await response.json()
        if (!controller.signal.aborted) setResult({ path, data })
      }).catch(() => { if (!controller.signal.aborted) setResult({ path }) })
    return () => controller.abort()
  }, [path])
  return result?.path === path ? result.data : null
}

function Trend({ weeks }: Pick<Stats, 'weeks'>) {
  if (!weeks.length) return <small>No ratings yet.</small>
  const start = Date.parse(weeks[0]!.week)
  const span = Date.parse(weeks.at(-1)!.week) - start
  const points = weeks.map(({ week, up, rated }) => ({
    week, label: week + ' · ' + up + ' of ' + rated + ' positive',
    x: span ? 28 + (Date.parse(week) - start) / span * 560 : 308,
    y: 116 - up / rated * 100,
  }))
  return <>
    <svg className="trend" viewBox="0 0 616 132" role="img" aria-label="Positive ratings by week">
      {[16, 66, 116].map(y => <path key={y} d={`M28 ${y}H588`} stroke="var(--line)" />)}
      {points.map((p, i) => {
        const prev = points[i - 1]
        return <g key={p.week}>
          {prev && Date.parse(p.week) - Date.parse(prev.week) === 604800000 &&
            <line x1={prev.x} y1={prev.y} x2={p.x} y2={p.y} stroke="currentColor" strokeWidth="3" />}
          <circle cx={p.x} cy={p.y} r="5" fill="currentColor"><title>{p.label}</title></circle>
        </g>
      })}
    </svg>
    <div className="week-labels">{points.map(p => <small key={p.week}>{p.label}</small>)}</div>
  </>
}

function Metric({ name, value, total }: { name: string; value: number; total?: number }) {
  return <div>{name}<strong>{total === undefined ? value : total ? Math.round(100 * value / total) + '%' : '—'}</strong>
    {total !== undefined && <small>{total ? value + ' of ' + total : 'No data'}</small>}</div>
}

function Summary({ stats, group }: { stats: Stats; group: boolean }) {
  const max = stats.complaints[0]?.[1] ?? 1
  return <>
    {stats.generated ? <div className="metrics">
      <Metric name={group ? 'Groups' : 'Generated'} value={stats.generated} />
      <Metric name="Positive ratings" value={stats.up} total={stats.rated} />
      <Metric name="Rated" value={stats.rated} total={stats.generated} />
    </div> : <p className="empty">No versions recorded for these filters.</p>}
    <section>
      <h2>Positive rating trend</h2>
      <Trend weeks={stats.weeks} />
      <h2>Most common complaints</h2>
      {!stats.complaints.length && <small>No complaints recorded.</small>}
      {stats.complaints.map(([key, n]) => <div className="complaint" key={key}>
        {feedbackCategories[key as keyof typeof feedbackCategories]}
        <span><i style={{ width: n / max * 100 + '%' }} /></span>{n}
      </div>)}
    </section>
    <section>
      <h2>Training dataset</h2>
      {stats.dataset ? <div className="metrics">
        <Metric name="Input/output examples" value={stats.dataset.examples} />
        <Metric name="Preference pairs" value={stats.dataset.pairs} />
      </div> : <small>{group ? 'Group ratings are kept separate from training examples.' : 'Not available yet'}</small>}
    </section>
  </>
}

function Remakes({ scope }: { scope: string }) {
  const data = useData<History>('/remakes?scope=' + scope)
  if (!data) return <small>{data === null ? 'Loading…' : 'Remake history unavailable.'}</small>
  if (!data.history.length) return <small>No remakes requested.</small>
  return <>{data.history.map(subject => subject.type !== 'group' && <article key={JSON.stringify(subject)}>
    <h3>{subject.version.card_key} · Original</h3>
    <VersionContent subject={subject} count={data.clips[subject.version.clip_sha256 ?? ''] ?? 0} />
    <Feedback subject={subject} />
  </article>)}</>
}

export function QualityPage({ sample }: { sample: boolean }) {
  const scope = sample ? 'isolated' : 'live'
  const [days, period] = useState('30')
  const [type, kind] = useState('snip')
  const [model, changeModel] = useState('')
  const [template, changeTemplate] = useState('')
  const [history, showHistory] = useState(false)
  const stats = useData<Stats>('/quality?' + new URLSearchParams({ scope, days, type, model, template }))
  return <main className="quality">
    <a onClick={navigateReview} className="mint" href={sample ? '?scope=isolated' : '?'}>← Review queue</a>
    <header>
      <h1>Snip quality</h1>
      <select aria-label="Period" value={days} onChange={e => period(e.target.value)}>
        {[7, 30, 90, 365].map(n => <option key={n} value={n}>Last {n} days</option>)}
        <option value="0">All time</option>
      </select>
    </header>
    <div className="filters">
      <select aria-label="Version type" value={type} onChange={e => { kind(e.target.value); changeModel(''); changeTemplate('') }}>
        <option value="snip">With clip</option><option value="summary">Written summaries</option><option value="group">Groups</option>
      </select>
      {stats?.templates.length ? <select aria-label="Instructions" value={template} onChange={e => changeTemplate(e.target.value)}>
        <option value="">All instructions</option>{stats.templates.map(t => <option key={t}>{t}</option>)}
      </select> : null}
      {stats?.models.length ? <select aria-label="Model" value={model} onChange={e => changeModel(e.target.value)}>
        <option value="">All models</option>{stats.models.map(m => <option key={m}>{m}</option>)}
      </select> : null}
    </div>
    {stats ? <Summary stats={stats} group={type === 'group'} /> : <p className="empty">{stats === null ? 'Loading…' : 'Quality data unavailable. Reload to retry.'}</p>}
    <details onToggle={e => showHistory(e.currentTarget.open)}>
      <summary>Remake history · all periods</summary>
      {history && <Remakes scope={scope} />}
    </details>
  </main>
}
