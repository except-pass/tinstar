import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { snipVersionId } from '../../shared/snipVersion'
import { applyFeedback, emptyFeedback, type FeedbackChange, type FeedbackEvent, type FeedbackSubject } from '../../shared/snipFeedback'

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

// Old offline drafts can predate server-supplied IDs. Never share the
// worker's temporary 'unknown' marker between unrelated cards.
function displayedId(version: Extract<FeedbackSubject, { version: unknown }>['version']) {
  return version.snip_version && version.snip_version !== 'unknown' ? version.snip_version : snipVersionId(version)
}

// The queue may already have moved on by the time an offline edit arrives.
export function saveFeedback(db: DatabaseSync, subject: FeedbackSubject, events: FeedbackEvent[], readOnly = false) {
  const group = subject.type === 'group' ? {
    topic: subject.topic,
    members: subject.members.map(v => ({ card_key: v.card_key, snipVersionId: displayedId(v) })),
  } : null
  const id = subject.type === 'group' ? digest(group) : displayedId(subject.version)
  const card = subject.type === 'group' ? null : subject.version.card_key
  const feedbackId = digest(['owner', subject.type, id])
  if (readOnly) return readFeedback(db, feedbackId)
  db.exec('SAVEPOINT feedback')
  try {
    const now = new Date().toISOString()
    const shown = db.prepare(`INSERT INTO snip_versions(id,subject,created,shown) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET shown=excluded.shown WHERE shown IS NULL`)
    shown.run(id, JSON.stringify(subject), now, now)
    // Expanding a group also exposes each written line, without rating it.
    if (subject.type === 'group') for (const version of subject.members) {
      shown.run(displayedId(version), JSON.stringify({ type: 'summary', version }), now, now)
    }
    const insert = db.prepare(`INSERT INTO snip_feedback_events
      (event_id, feedback_id, at, actor, subject_type, subject_id, card_key, kind, payload, schema_version)
      VALUES (?, ?, ?, 'owner', ?, ?, ?, ?, ?, 1) ON CONFLICT(event_id) DO NOTHING`)
    const append = (eventId: string, kind: string, payload: unknown) =>
      insert.run(eventId, feedbackId, new Date().toISOString(), subject.type, id, card, kind, JSON.stringify(payload))
    if (group && events.length) append('group:' + id, 'group_snapshot', group)
    for (const event of events) {
      if (event.kind === 'text') {
        const edit = event.payload.edit
        const newer = db.prepare(`SELECT 1 FROM snip_feedback_events WHERE feedback_id=? AND kind='text'
          AND json_extract(payload,'$.edit.id')=? AND json_extract(payload,'$.edit.revision')>=? LIMIT 1`)
          .get(feedbackId, edit?.id ?? event.event_id, edit?.revision ?? 0)
        if (newer) continue
      }
      if (event.kind === 'transcript') {
        const { state, text, job_id, revision } = event.payload
        if (state === 'automatic' && !text.trim()) continue
        const newer = db.prepare(`SELECT 1 FROM snip_feedback_events WHERE feedback_id=? AND kind='transcript'
          AND json_extract(payload,'$.job_id')=? AND (? = 'automatic' OR
            (json_extract(payload,'$.state') <> 'automatic' AND COALESCE(json_extract(payload,'$.revision'),0)>=?)) LIMIT 1`)
          .get(feedbackId, job_id, state, revision ?? 0)
        if (newer) continue
        append(state === 'automatic' ? 'voice:' + job_id : event.event_id, event.kind,
          state === 'deleted' || !text.trim() ? { ...event.payload, state: 'deleted', text: '' } : event.payload)
        continue
      }
      if (event.kind !== 'remake') {
        append(event.event_id, event.kind, event.payload)
        continue
      }
      const last = db.prepare("SELECT payload FROM snip_feedback_events WHERE feedback_id=? AND kind='remake' ORDER BY seq DESC LIMIT 1").get(feedbackId)
      if (group || (last && JSON.parse(String(last.payload)).state !== 'failed')) continue
      // Freeze the correction at the tap, even if more edits arrive in this batch.
      const tip = db.prepare('SELECT MAX(seq) AS seq FROM snip_feedback_events WHERE feedback_id=?').get(feedbackId)
      append(event.event_id, 'remake', { request_id: event.event_id, feedback_seq: tip?.seq ?? 0,
        state: 'requested', new_subject_id: null })
    }

    const state = readFeedback(db, feedbackId)
    db.exec('RELEASE feedback')
    return state
  } catch (error) {
    db.exec('ROLLBACK TO feedback; RELEASE feedback')
    throw error
  }
}

function readFeedback(db: DatabaseSync, feedbackId: string) {
  const rows = db.prepare(`SELECT seq, kind, payload FROM snip_feedback_events WHERE seq IN (
    SELECT MAX(seq) FROM snip_feedback_events WHERE feedback_id = ?
    AND kind IN ('rating','categories','text','transcript','remake') GROUP BY kind
  ) ORDER BY seq`).all(feedbackId)
  let state = emptyFeedback
  for (const row of rows) {
    if (row.kind === 'remake') {
      const { state: status, reason, new_subject_id } = JSON.parse(String(row.payload))
      const child = new_subject_id && db.prepare('SELECT subject FROM snip_versions WHERE id=?').get(new_subject_id)
      state = { ...state, seq: Number(row.seq), remake: { state: status, reason,
        subject: child ? JSON.parse(child.subject) : undefined } }
      continue
    }
    const event = { kind: row.kind, payload: JSON.parse(String(row.payload)) } as FeedbackChange
    state = applyFeedback({ ...state, seq: Number(row.seq) }, event)
  }
  return state
}
