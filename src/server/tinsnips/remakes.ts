import type { DatabaseSync } from 'node:sqlite'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { snipVersionId } from '../../shared/snipVersion'
import type { TinsnipsPlaceRequest } from '../../shared/tinsnipsApi'

export function remakeHistory(db: DatabaseSync): FeedbackSubject[] {
  return db.prepare(`SELECT subject FROM snip_versions WHERE id IN
    (SELECT subject_id FROM snip_feedback_events WHERE kind='remake') ORDER BY created DESC`)
    .all().map(row => JSON.parse(String(row.subject)))
}

// A remake is a presentation only. It can finish after approval, when the card
// is no longer in the queue. Never run intake or change the review cutoff here.
export function finishRemake(db: DatabaseSync, data: TinsnipsPlaceRequest, at: string, clip: string | null) {
  const request = data.remake_request_id!
  const row = db.prepare(`SELECT e.*,v.subject FROM snip_feedback_events e JOIN snip_versions v ON v.id=e.subject_id
    WHERE e.event_id=? AND e.card_key=? AND e.kind='remake'`).get(request, data.card_key)
  if (!row) return null
  const payload = JSON.parse(String(row.payload))
  if (payload.state !== 'requested') return null
  const terminal = 'remake:' + request
  const prior = db.prepare('SELECT payload,at FROM snip_feedback_events WHERE event_id=?').get(terminal)
  if (prior) return { ...JSON.parse(String(prior.payload)), logged_at: prior.at }
  const parent = JSON.parse(String(row.subject)) as FeedbackSubject
  if (parent.type === 'group') return null
  const version = { ...parent.version, text: data.line ?? data.got ?? '', result_version: terminal, clip_sha256: clip }
  const child = data.remake_failure ? null : snipVersionId(version)
  const result = { ...payload, state: child ? 'ready' : 'failed', new_subject_id: child, reason: data.remake_failure }
  db.exec('SAVEPOINT finish_remake')
  try {
    if (child) db.prepare('INSERT INTO snip_versions(id,subject,created,parent) VALUES(?,?,?,?)')
      .run(child, JSON.stringify({ type: clip ? 'snip' : 'summary', version: { ...version, snip_version: child } }), at, row.subject_id!)
    db.prepare(`INSERT INTO snip_feedback_events
      (event_id,feedback_id,at,actor,subject_type,subject_id,card_key,kind,payload,schema_version)
      VALUES(?,?,?,'owner',?,?,?,'remake',?,1)`)
      .run(terminal, row.feedback_id!, at, row.subject_type!, row.subject_id!, data.card_key, JSON.stringify(result))
    db.exec('RELEASE finish_remake')
    return { ...result, logged_at: at }
  } catch (error) {
    db.exec('ROLLBACK TO finish_remake; RELEASE finish_remake')
    throw error
  }
}
