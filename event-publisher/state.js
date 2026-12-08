import { isDeepStrictEqual } from 'node:util'

export const subjectToken = value => Buffer.from(value).toString('base64url')

export function preserveStateRevision(before, fields, observation) {
  const watermark = before?.revision
  const sameRevision = watermark !== undefined && fields.revision === watermark
  const stale = watermark !== undefined && fields.revision !== undefined && fields.revision < watermark
  const conflict = sameRevision && (before.conflict || before.knownState != null &&
    fields.state !== null && !isDeepStrictEqual(before.knownState, fields.state))
  const revision = stale ? watermark : fields.revision ?? watermark
  const state = stale || conflict ? null : fields.state
  const knownState = state ?? (revision === watermark ? before?.knownState : null)
  return { fields: { ...fields, state, revision, knownState, conflict: conflict || revision === watermark && before?.conflict },
    stateObservation: observation && { ...observation, state, revision } }
}

export function recordStatePoll(journal, source, { startedAt, observedAt, generatedAt, maxAgeMs, samples, reason = null, partial = false, emptyHealthy = false }, options) {
  const entries = samples.map(({ id, topic, state, revision, measuredAt, evidence }) => {
    const now = Date.parse(observedAt)
    const lifetime = now + maxAgeMs
    const measured = measuredAt ? Date.parse(measuredAt) : now
    const deadline = Math.min(lifetime, measured + maxAgeMs)
    const fresh = measured <= now && deadline > now
    const value = fresh ? state : null
    return {
      id, startedAt, observedAt, fields: { state: value, revision }, related: [], evidence,
      stateObservation: { topic, state: value, revision, freshUntil: new Date(fresh ? deadline : lifetime).toISOString() },
    }
  })
  const unavailable = entries.filter(entry => entry.fields.state === null).length
  return journal.recordProviderPoll(source, {
    startedAt, observedAt, generatedAt, entries, counts: { observed: entries.length - unavailable, unknown: unavailable },
    health: unavailable === entries.length && (entries.length || (!emptyHealthy && !generatedAt) || partial) ? 'unavailable' : unavailable || partial ? 'partial' : 'ok',
    reason: reason ?? (unavailable ? 'some current state could not be verified' : null),
  }, (before, fields, { entry }) => ({ changes: [], ...preserveStateRevision(before, fields, entry.stateObservation) }), options)
}
