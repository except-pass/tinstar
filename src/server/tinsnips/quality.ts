import { z } from 'zod'
import type { Entry as Attempt } from './corpus'
import { datasetSelection, decodeRecord } from './dataset'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { DatabaseSync as Database } from 'node:sqlite'
import { feedbackCategories, type FeedbackSubject } from '../../shared/snipFeedback'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
type Kind = FeedbackSubject['type']
type Version = {
  id: string; type: Kind; at: string; shown: boolean; displayedAt?: string
  rating?: 'up' | 'down' | null; reasons: string[]; attempt?: Attempt
}

function records(root?: string): Attempt[] | null {
  if (!root) return null
  try {
    const db = new DatabaseSync(join(root, 'tinsnips', 'corpus.sqlite'), { readOnly: true })
    try {
      return db.prepare("SELECT payload,hash FROM records WHERE kind='attempt' OR stage IN ('rating','remake','placement') ORDER BY rowid").all()
        .map(decodeRecord)
    } finally { db.close() }
  } catch { return null } // The generation store can be installed independently.
}

const writingDate = z.string().datetime({ offset: true })

function linkWriter(item: Version, writer?: Attempt, fallback = item.at) {
  if (item.attempt) return
  item.attempt = writer
  item.at = writer && writingDate.safeParse(writer.at).success && Number.isFinite(Date.parse(writer.at)) ? writer.at : item.displayedAt ?? fallback
}

export function qualityRows(db: Database, root?: string) {
  const versions = new Map<string, Version>()
  const displays = new Map<string, Version[]>()
  for (const row of db.prepare('SELECT id,subject,created,shown FROM snip_versions').all()) {
    const id = String(row.id)
    const subject = JSON.parse(String(row.subject)) as FeedbackSubject
    const item: Version = { id, type: subject.type, at: String(row.created),
      shown: !!row.shown, displayedAt: row.shown ? String(row.shown) : undefined, reasons: [] }
    versions.set(id, item)
    if (subject.type !== 'group') {
      const key = JSON.stringify([subject.version.card_key, subject.version.result_version])
      const list = displays.get(key) ?? []
      list.push(item)
      displays.set(key, list)
    }
  }
  // A rating predating display tracking is also proof of display.
  for (const row of db.prepare(`SELECT subject_id,subject_type,at,kind,payload FROM snip_feedback_events
    WHERE seq IN (SELECT MAX(seq) FROM snip_feedback_events WHERE kind IN ('rating','categories')
      GROUP BY feedback_id,kind) ORDER BY seq`).all()) {
    const id = String(row.subject_id)
    const item: Version = versions.get(id) ?? { id, type: row.subject_type as Kind, at: String(row.at), shown: true, reasons: [] }
    const value = JSON.parse(String(row.payload))
    if (row.kind === 'rating') item.rating = value.value
    else item.reasons = [...new Set<string>(value.ids)].filter(key => Object.hasOwn(feedbackCategories, key))
    versions.set(id, item)
  }
  const corpus = records(root)
  const writers = new Map((corpus ?? []).filter(a => a.kind === 'attempt' && a.outcome === 'success' &&
    (a.stage === 'writing' || a.stage === 'correction')).map(a => [a.id, a]))
  function generated(id: string, source: Attempt): Version {
    const item: Version = versions.get(id) ?? { id, type: source.assets.some(a => a.role === 'clip') ? 'snip' : 'summary',
      shown: false, reasons: [], at: source.at }
    versions.set(id, item)
    return item
  }
  const verdicts = new Set<string>()
  const placed = new Set<string>()
  const placements = new Map<string, Version[]>()
  for (const placement of corpus ?? []) {
    if (placement.kind !== 'event' || placement.stage !== 'placement') continue
    verdicts.add(placement.version)
    if (placement.outcome !== 'placed' || !placement.version || placement.version === 'unknown') continue
    const parent = placement.parent && writers.get(placement.parent)
    const writer = parent && parent.card === placement.card ? parent : undefined
    if (writer) placed.add(writer.id)
    const key = JSON.stringify([placement.card, placement.version])
    const items = displays.get(key) ?? [generated(key, placement)]
    placements.set(key, items)
    for (const item of items) linkWriter(item, writer, placement.at)
  }
  for (const attempt of writers.values()) {
    if (placed.has(attempt.id)) continue
    const result = attempt.payload.resultVersion
    const items = typeof result === 'string' && placements.get(JSON.stringify([attempt.card, result]))
    if (items) {
      for (const item of items) linkWriter(item, attempt)
      continue
    }
    const id = attempt.version
    if (!id || id === 'unknown' || verdicts.has(id) || (!versions.has(id) && !/^[a-f0-9]{64}$/.test(id)) ||
        displays.has(JSON.stringify([attempt.card, id]))) continue
    linkWriter(generated(id, attempt), attempt)
  }
  return { versions, corpus }
}

type Data = ReturnType<typeof qualityRows>
const day = 86400000
export function inPeriod(days: number, now: number) {
  const since = days > 0 ? now - days * day : 0
  return (at: string) => {
    const time = Date.parse(at)
    return time >= since && time <= now
  }
}

function weekOf(at: string) {
  const date = new Date(at)
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
  return date.toISOString().slice(0, 10)
}

export function quality({ versions, corpus }: Data, query: URLSearchParams, now = Date.now()) {
  const days = Number(query.get('days') ?? 30)
  const within = inPeriod(days, now)
  const kind = query.get('type') ?? 'snip'
  const model = query.get('model')
  const template = query.get('template')
  const matches = (a?: Attempt) => (!model || a?.payload.model === model) && (!template || a?.payload.template === template)
  const all = [...versions.values()].filter(v => v.type === kind)
  const options = (field: 'model' | 'template') => [...new Set(all.map(v => v.attempt?.payload[field])
    .filter((x): x is string => typeof x === 'string' && !!x))].sort()
  const selected = all.filter(v => within(v.at) && matches(v.attempt))
  const weeks = new Map<string, { week: string; rated: number; up: number }>()
  const counts = new Map<string, number>()
  let rated = 0, up = 0
  for (const v of selected) {
    if (!v.rating) continue
    rated++
    const week = weekOf(v.at)
    const point = weeks.get(week) ?? { week, rated: 0, up: 0 }
    point.rated++
    if (v.rating === 'up') {
      up++
      point.up++
    } else for (const reason of v.reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
    weeks.set(week, point)
  }
  const included = (a: Attempt) => matches(a) && within(a.at) &&
    (versions.get(a.version)?.type ?? (a.assets.some(x => x.role === 'clip') ? 'snip' : 'summary')) === kind
  let dataset = null
  if (corpus && kind !== 'group') {
    const { preferred } = datasetSelection(corpus)
    let examples = 0, pairs = 0
    for (const row of corpus) {
      if (!row.eligible) continue
      if (included(row)) examples++
      const after = preferred(row)
      if (after && included(after)) pairs++
    }
    dataset = { examples, pairs }
  }
  return { models: options('model'), templates: options('template'), generated: selected.length,
    shown: selected.filter(v => v.shown).length, rated, up, dataset,
    weeks: [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)),
    complaints: [...counts.entries()].sort((a, b) => b[1] - a[1]) }
}
