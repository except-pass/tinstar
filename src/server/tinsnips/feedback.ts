import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { snipVersionId } from '../../shared/snipVersion'
import { applyFeedback, emptyFeedback, type FeedbackChange, type FeedbackEvent, type FeedbackSubject } from '../../shared/snipFeedback'

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

// The queue may already have moved on by the time an offline edit arrives.
export function saveFeedback(db: DatabaseSync, subject: FeedbackSubject, events: FeedbackEvent[]) {
  const group = subject.type === 'group' ? {
    topic: subject.topic,
    members: subject.members.map(v => ({ card_key: v.card_key, snipVersionId: snipVersionId(v) })),
  } : null
  const id = subject.type === 'group' ? digest(group) : snipVersionId(subject.version)
  const card = subject.type === 'group' ? null : subject.version.card_key
  const feedbackId = digest(['owner', subject.type, id])
  db.exec('SAVEPOINT feedback')
  try {
    const insert = db.prepare(`INSERT INTO snip_feedback_events
      (event_id, feedback_id, at, actor, subject_type, subject_id, card_key, kind, payload, schema_version)
      VALUES (?, ?, ?, 'owner', ?, ?, ?, ?, ?, 1) ON CONFLICT(event_id) DO NOTHING`)
    const append = (eventId: string, kind: string, payload: unknown) =>
      insert.run(eventId, feedbackId, new Date().toISOString(), subject.type, id, card, kind, JSON.stringify(payload))
    if (group && events.length) append('group:' + id, 'group_snapshot', group)
    for (const event of events) append(event.event_id, event.kind, event.payload)

    const rows = db.prepare(`SELECT seq, kind, payload FROM snip_feedback_events WHERE seq IN (
      SELECT MAX(seq) FROM snip_feedback_events WHERE feedback_id = ?
      AND kind IN ('rating','categories','text','transcript') GROUP BY kind
    ) ORDER BY seq`).all(feedbackId)
    let state = emptyFeedback
    for (const row of rows) {
      const event = { kind: row.kind, payload: JSON.parse(String(row.payload)) } as FeedbackChange
      state = applyFeedback({ ...state, seq: Number(row.seq) }, event)
    }
    db.exec('RELEASE feedback')
    return state
  } catch (error) {
    db.exec('ROLLBACK TO feedback; RELEASE feedback')
    throw error
  }
}
