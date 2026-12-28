import { voiceModel } from '../../shared/snipVoice'
import { expectedSnipTime } from './snipProgress'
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

export function saveRecording(db: DatabaseSync, subject: FeedbackSubject, job_id: string, text: string) {
  const event_id = 'voice:' + job_id
  const event: Recording = { event_id, kind: 'transcript', payload: { job_id, text, state: 'automatic', model: voiceModel } }
  saveEvents(db, subject, [event])
  // A replay after commit can hit ON CONFLICT. Verify the committed row before releasing the audio.
  const row = db.prepare(`SELECT subject_id, subject_type, card_key, payload FROM snip_feedback_events
    WHERE event_id=? AND kind='transcript'`).get(event_id)
  const payload = row && JSON.parse(String(row.payload))
  if (!row || row.subject_id !== subjectId(subject) || row.subject_type !== subject.type ||
      row.card_key !== (subject.type === 'group' ? null : subject.version.card_key) ||
      payload.job_id !== job_id || payload.state !== 'automatic' || payload.text !== text) {
    throw new Error('Recording readback failed')
  }
}

function groupSnapshot(subject: Extract<FeedbackSubject, { type: 'group' }>) {
  return {
    topic: subject.topic,
    members: subject.members.map(v => ({ card_key: v.card_key, snipVersionId: displayedId(v) })),
  }
}

function subjectId(subject: FeedbackSubject) {
  return subject.type === 'group' ? digest(groupSnapshot(subject)) : displayedId(subject.version)
}

// The queue may already have moved on by the time an offline edit arrives.
export function saveFeedback(db: DatabaseSync, subject: FeedbackSubject, events: FeedbackEvent[], readOnly = false) {
  return saveEvents(db, subject, events, readOnly)
}

type Recording = { event_id: string; kind: 'transcript'; payload: { job_id: string; text: string; state: 'automatic'; model: string } }

function saveEvents(db: DatabaseSync, subject: FeedbackSubject, events: (FeedbackEvent | Recording)[], readOnly = false) {
  const group = subject.type === 'group' ? groupSnapshot(subject) : null
  const id = subjectId(subject)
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
    const append = (eventId: string, kind: string, payload: unknown, at = new Date().toISOString()) =>
      insert.run(eventId, feedbackId, at, subject.type, id, card, kind, JSON.stringify(payload))
    if (group && events.length) append('group:' + id, 'group_snapshot', group)
    for (const event of events) {
      if (event.kind === 'text') {
        const edit = event.payload.edit
        const newer = db.prepare(`SELECT 1 FROM snip_feedback_events WHERE feedback_id=? AND kind='text'
          AND json_extract(payload,'$.edit.id')=? AND json_extract(payload,'$.edit.revision')>=? LIMIT 1`)
          .get(feedbackId, edit?.id ?? event.event_id, edit?.revision ?? 0)
        if (newer) continue
      }
      if (event.kind !== 'remake') {
        append(event.event_id, event.kind, event.payload)
        continue
      }
      const last = db.prepare("SELECT payload FROM snip_feedback_events WHERE feedback_id=? AND kind='remake' ORDER BY seq DESC LIMIT 1").get(feedbackId)
      if (group || (last && JSON.parse(String(last.payload)).state !== 'failed')) continue
      // Freeze the correction at the tap, even if more edits arrive in this batch.
      const tip = db.prepare(`SELECT MAX(seq) AS seq FROM snip_feedback_events
        WHERE feedback_id=? AND kind IN ('rating','categories','text')`).get(feedbackId)
      const requestedAt = new Date().toISOString()
      append(event.event_id, 'remake', { request_id: event.event_id, feedback_seq: tip?.seq ?? 0,
        state: 'requested', expected_at: expectedSnipTime(db, requestedAt), new_subject_id: null }, requestedAt)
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
    AND kind IN ('rating','categories','text','remake') GROUP BY kind
  ) ORDER BY seq`).all(feedbackId)
  let state = emptyFeedback
  for (const row of rows) {
    if (row.kind === 'remake') {
      const { state: status, reason, new_subject_id, expected_at, step } = JSON.parse(String(row.payload))
      const child = new_subject_id && db.prepare('SELECT subject FROM snip_versions WHERE id=?').get(new_subject_id)
      state = { ...state, seq: Number(row.seq), remake: { state: status, reason, expected_at, step,
        subject: child ? JSON.parse(child.subject) : undefined } }
      continue
    }
    const event = { kind: row.kind, payload: JSON.parse(String(row.payload)) } as FeedbackChange
    state = { ...state, seq: Number(row.seq) }
    state = applyFeedback(state, event)
  }
  return state
}
