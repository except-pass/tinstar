import { createHash } from 'node:crypto'
import { CODEX_ACTIVITY_FRESH_MS, codexTurn } from '../shared/codexActivity'
import { retainedExecutionLiveness } from '../shared/executionLiveness'
import { releasePull } from '../shared/pullIdentity'
import { parsePullUrl } from '../server/fleet/attention'
import type { SourceSnapshot } from '../server/reconciliation'
import { dispatchForTask } from '../server/reconciliation/dispatchProvenance'
import { workerReviewPublication } from '../server/reconciliation/ownerRequestEvidence'
import { ageObservation } from '../server/reconciliation/observation'
import { tswEvidence } from '../server/reconciliation/tswSnapshot'
import { isPublishedReviewDetail } from '../server/reconciliation/workerLinkReport'

type Home = SourceSnapshot['fleet'][number]
type Fleet = NonNullable<Home['observation']['data']>
type Task = Fleet['tasks'][number]
type Backlog = NonNullable<Fleet['backlog']>[number]
type EventDetails =
  | { target: 'In Progress' }
  | { target: 'Ready for Review'; pull: string; head: string | null }

export type StatusEvent = EventDetails & {
  key: string
  home: string
  task: string
  actor: string
  owner: string
  expiresAt: string | null
  spawnedAt?: number
  startIds?: string[]
  id: string
  evidence: string
}
export type StatusSourceFinding = { home: string; key?: string; task?: string; reason: string }

const eventId = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const pullUrl = (value: unknown) => typeof value === 'string' && parsePullUrl(value) ? value : null
const eventVerb = (value: string | null) => value?.trim().match(/^([a-z-]+)(?=\s|:|$)/i)?.[1]?.toLowerCase()
// TSW Owner dropdown values follow the owner/main convention agreed on 2026-11-23.
const mateAuthority = new Map([
  ['main', { actor: 'Firstmate', owner: 'Firstmate' }],
  ['hulk', { actor: 'Firstmate Hulk', owner: 'Hulk' }],
])

export function authority(label: string) {
  return mateAuthority.get(label) ?? { actor: `Firstmate ${label}`, owner: `Firstmate ${label}` }
}

function* classify(id: string, task: Task | undefined, now: number) {
  function event(details: EventDetails, witness: unknown, evidence: string, expiresAt?: number) {
    return { details, witness, evidence, expiresAt }
  }
  const state = task?.current_state.freshness === 'fresh' ? task.current_state : null
  const detail = typeof state?.detail === 'string' ? state.detail : ''
  const last = task?.lastEventText ?? (typeof task?.last_event.raw === 'string' ? task.last_event.raw : null)
  const verb = eventVerb(last)
  const summary = last?.replace(/^[^:]*:\s*/, '').trim()
  const attempt = task?.[tswEvidence]
  const pull = pullUrl(task?.pr.url)
  const mergedState = detail === 'PR merged' || detail === 'run passed: PR merged' ||
    detail === 'checks green: PR merged (ci monitor ended)'
  const mergedEvent = verb === 'merged' || verb === 'landed' || verb === 'done' &&
    /^(?:merged\b|landed\b|PR https:\/\/github\.com\/\S+\/pull\/\d+ merged\b)/i.test(summary ?? '')
  const publication = task && workerReviewPublication(task)
  if (isPublishedReviewDetail(detail) && attempt?.yolo !== 'on') {
    if (!pull) yield 'review-without-pull-evidence'
    else if (attempt?.yolo === 'off') {
      const head = publication && publication.id === releasePull(pull)?.id ? publication.head : null
      yield event({ target: 'Ready for Review', pull, head }, pull, `First Mate reported checks green. ${pull}`)
    } else yield 'merge-authority-unavailable'
  }
  if (!mergedState && !mergedEvent && task?.identity.spawn_gen && task.endpoint.exists !== false && task.endpoint.agent_alive !== 'dead' &&
    task.endpoint.status !== 'dead') {
    const openTurn = codexTurn(task, now) === true
    if (openTurn || state && retainedExecutionLiveness(task, now) === 'running') {
      yield event({ target: 'In Progress' }, 'spawned', `First Mate worker ${id} is active (attempt ${task.identity.spawn_gen}).`,
        openTurn ? Date.parse(task.codex!.observed_at!) + CODEX_ACTIVITY_FRESH_MS : undefined)
    }
  }
}

export function collectTswEvents(fleet: SourceSnapshot['fleet'], now: number) {
  const findings: StatusSourceFinding[] = []
  const byKey = new Map<string, StatusEvent[][]>()
  for (const { source, observation: read } of fleet) {
    const home = source.home
    const observation = ageObservation(read, now)
    if (observation.status !== 'fresh' || observation.coverage !== 'complete' || !observation.data) {
      findings.push({ home, reason: `snapshot-${observation.status}-${observation.coverage}` })
      continue
    }
    const label = source.label?.trim()
    const rows = new Map(observation.data.backlog?.map(row => [row.id, row]))
    const joined = new Set<Backlog>()
    const subjects = observation.data.tasks.filter(task => task.kind !== 'secondmate').map(task => {
      const id = task.identity.task_id
      const row = rows.get(task.backlog.id ?? id)
      if (row) joined.add(row)
      return { id, task, row }
    })
    const backlogOnly = [...rows.values()].filter(row => !joined.has(row)).map(row => ({ id: row.id, row, task: undefined }))
    for (const { id, task, row } of [...subjects, ...backlogOnly]) {
      if (typeof id !== 'string' || !id) continue
      const dispatch = dispatchForTask(task?.[tswEvidence] ?? {}, row?.[tswEvidence])
      if (dispatch.status !== 'card') {
        const conflictingKeys = new Set([task?.[tswEvidence]?.dispatchProvenance, row?.[tswEvidence]?.dispatchProvenance]
          .flatMap(provenance => provenance?.status === 'card' ? [provenance.cardId] : []))
        for (const key of conflictingKeys) findings.push({ home, key, task: id, reason: 'conflicting-card-declarations' })
        continue
      }
      const key = dispatch.cardId
      if (!label) {
        findings.push({ home, key, task: id, reason: 'snapshot-label-missing' })
        continue
      }
      const events: StatusEvent[] = []
      for (const signal of classify(id, task, now)) {
        if (typeof signal === 'string') {
          findings.push({ home, key, task: id, reason: signal })
          continue
        }
        const generation = task?.identity.spawn_gen ?? null
        const spawnSeconds = /^s(\d+\.\d+)\.\d+$/.exec(generation ?? '')?.[1]
        const expiresAt = signal.expiresAt === undefined ? observation.expiresAt
          : new Date(Math.min(signal.expiresAt, observation.expiresAt ? Date.parse(observation.expiresAt) : Infinity)).toISOString()
        events.push({
          ...signal.details, ...authority(label), key, home, task: id, expiresAt,
          id: eventId([home, id, generation, signal.details.target, signal.witness]),
          evidence: signal.evidence,
          ...(signal.details.target === 'Ready for Review' && { startIds: [eventId([home, id, generation, 'In Progress', 'spawned'])] }),
          ...(spawnSeconds && { spawnedAt: Number(spawnSeconds) * 1000 }),
        })
      }
      if (events.length) byKey.set(key, [...byKey.get(key) ?? [], events])
    }
  }
  return { events: new Map([...byKey].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))), findings }
}

export function arbitrateTswEvents(key: string, subjects: StatusEvent[][], conflicting: boolean) {
  const candidates = subjects.flatMap(subject => subject.slice(0, 1))
  const [first, ...others] = candidates
  if (!first || conflicting) return { events: [], competing: candidates }
  const verifiedReviews = candidates.filter((candidate): candidate is Extract<StatusEvent, { target: 'Ready for Review' }> =>
    candidate.target === 'Ready for Review' && !!candidate.head && !!releasePull(candidate.pull))
  const verified = verifiedReviews[0]
  const pull = verified ? releasePull(verified.pull) : null
  if (verified && pull && candidates.every(candidate =>
    candidate.target === 'In Progress' ||
    candidate.target === 'Ready for Review' && releasePull(candidate.pull)?.id === pull.id &&
      (candidate.head === verified.head || candidate.head === null))) {
    const ordered = [...verifiedReviews].sort((a, b) => a.id.localeCompare(b.id))
    const actors = [...new Set(ordered.map(candidate => candidate.actor))].sort()
    const expiresAt = ordered.flatMap(candidate => candidate.expiresAt ?? []).sort()[0] ?? null
    return { events: [{ ...verified, owner: ordered[0]!.owner, pull: pull.url,
      actor: actors.join(', '), expiresAt, startIds: ordered.flatMap(candidate => candidate.startIds ?? []), id: eventId([key, pull.url, verified.head]) }], competing: [] }
  }
  return others.length ? { events: [], competing: candidates } : { events: subjects.find(subject => subject.length)!, competing: [] }
}
