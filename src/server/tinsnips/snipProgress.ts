import type { DatabaseSync } from 'node:sqlite'

export function expectedSnipTime(db: DatabaseSync, start: string) {
  const rows = db.prepare(`
    WITH makes AS (
      SELECT operation_id, requested_at, ready_at FROM snip_requests WHERE state='ready' AND ready_at IS NOT NULL
      UNION ALL
      SELECT h.operation_id, h.requested_at, json_extract(p.payload,'$.at')
      FROM placement_history p JOIN snip_history h ON h.operation_id=json_extract(p.payload,'$.payload.request')
      WHERE json_extract(p.payload,'$.payload.final.placement.snip_requested')=1
    )
    SELECT requested_at, MIN(ready_at) AS ready_at FROM makes
    WHERE ready_at >= requested_at GROUP BY operation_id
    UNION ALL
    SELECT r.at, t.at FROM snip_feedback_events r
    JOIN snip_feedback_events t ON t.event_id='remake:' || r.event_id
    WHERE r.kind='remake' AND t.kind='remake' AND t.at >= r.at
      AND json_extract(r.payload,'$.state')='requested' AND json_extract(t.payload,'$.state')='ready'
    ORDER BY ready_at DESC LIMIT 5
  `).all()
  if (!rows.length) return undefined
  const durations = rows.map(row => Date.parse(String(row.ready_at)) - Date.parse(String(row.requested_at)))
    .sort((a, b) => a - b)
  const mid = Math.floor(durations.length / 2)
  const median = durations.length % 2 ? durations[mid]!
    : (durations[mid - 1]! + durations[mid]!) / 2
  return new Date(Date.parse(start) + median).toISOString()
}

export function snipProgress(db: DatabaseSync, operation: string) {
  const row = db.prepare('SELECT requested_at, expected_at, step FROM snip_requests WHERE operation_id=?').get(operation)!
  return {
    snip_ready_at: row.expected_at == null ? expectedSnipTime(db, String(row.requested_at)) : String(row.expected_at),
    snip_step: row.step == null ? undefined : String(row.step),
  }
}

const openRemake = `kind='remake' AND json_extract(payload,'$.state')='requested'
  AND NOT EXISTS (SELECT 1 FROM snip_feedback_events t WHERE t.event_id='remake:' || r.event_id)`

export function pendingRemakes(db: DatabaseSync) {
  return db.prepare(`SELECT event_id, card_key, at, payload FROM snip_feedback_events r
    WHERE ${openRemake} ORDER BY seq`).all().map(row => {
    const progress = JSON.parse(String(row.payload))
    return {
      request_id: row.event_id, card_key: row.card_key, snip_step: progress.step,
      snip_ready_at: progress.expected_at ?? expectedSnipTime(db, String(row.at)),
    }
  })
}

export function saveSnipStep(db: DatabaseSync, card: string, step: string, remake?: string) {
  if (remake) return db.prepare(`UPDATE snip_feedback_events AS r
    SET payload=json_set(payload,'$.step',?)
    WHERE event_id=? AND card_key=? AND ${openRemake}`).run(step, remake, card).changes
  // A placement can supersede an older pending version without fulfilling it.
  return db.prepare(`UPDATE snip_requests SET step=? WHERE rowid=(
    SELECT r.rowid FROM snip_requests r WHERE card_key=? AND state='preparing'
    AND NOT EXISTS (SELECT 1 FROM intake_verdicts v WHERE v.card_key=r.card_key
      AND v.review_cycle_id=r.review_cycle_id AND v.logged_at>r.requested_at
      AND json_extract(v.verdict_json,'$.placement.place') IN ('individual','bulk'))
    ORDER BY requested_at DESC, rowid DESC LIMIT 1)`).run(step, card).changes
}
