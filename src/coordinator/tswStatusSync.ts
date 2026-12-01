import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import type { SourceSnapshot } from '../server/reconciliation'
import { tswReviewer as reviewer, type JiraHistoryCursor, type JiraTrackedChange, type JiraWork, type JiraWorkCard } from '../server/reconciliation/jiraWork'
import { jiraTransitions, jiraTransitionDestination, JiraWorkInputError, type JiraEdit, type JiraTransition } from '../server/reconciliation/jiraWorkRules'
import { acquireLock } from '../server/infra/lock'
import { arbitrateTswEvents, collectTswEvents, type StatusEvent } from './tswStatusEvents'

type ReviewNote = Awaited<ReturnType<JiraWork['tswReviewNote']>>
type Step = JiraTransition | JiraEdit
type CardState = Pick<JiraWorkCard, 'status' | 'assignee_id' | 'owner'>
type Pending = { eventId: string; target?: StatusEvent['target']; input: Step; actor: string; before: CardState; reviewComment?: string | null; unconfirmed?: number; retry?: boolean; rejectedAttempts?: number }
type NoteRepair = { input: JiraTransition; actor: string; attempts: number; queuedAt?: number }
type Checkpoint = { cardId: string; cursor: JiraHistoryCursor; eventId: string; target?: Pending['target']; completed: string[]; pending?: Pending; noteRepairs?: NoteRepair[]; statusVersion?: string; ownerStatusAt?: number | null; clearedOwnerEvents?: string[]; preserveAssignee?: boolean; rejectedSteps?: Record<string, number>; handledEvents?: string[]; appliedEvents?: string[]; reviewNotes?: string[] }
type StatusAudit = { provider: 'jira'; time: string; cardId: string | null; result: string; home?: string; task?: string; eventId?: string; operationId?: string; detail?: string; from?: string; target?: StatusEvent['target'] | 'Queued'; transitions?: JiraTransition['verb'][] }
type Options = {
  jira?: Pick<JiraWork, 'readTswCard' | 'statusHistory' | 'tswReviewNote' | 'edit' | 'transition' | 'findAssignableAccount' | 'repairTransitionAudit' | 'writeDispatched'> &
    Partial<Pick<JiraWork, 'followOnCandidates' | 'queueFollowOn' | 'followOnPickup'>>
  apply: boolean; maxCards?: number; cards?: string[]; stateFile: string
  audit: (entry: StatusAudit) => Promise<void>
  now?: () => number
}

const linearVerbs = ['Fast-track', 'Queue', 'Start', 'Submit for Review'] as const
const noteRepairLimit = 3
const stepAttemptLimit = 3
const isEdit = (step: Step): step is JiraEdit => 'kind' in step
function obsoleteStep({ input, target }: Pending) {
  if (target !== undefined && target !== 'In Progress' && target !== 'Ready for Review') return true
  return isEdit(input)
    ? !!input.add_questions || !!input.answers || input.blocker !== undefined
    : !linearVerbs.some(verb => input.verb === verb)
}
function attemptId({ input, retry, rejectedAttempts = 0 }: Pending) {
  const id = rejectedAttempts ? `${input.operation_id}-attempt-${rejectedAttempts + 1}` : input.operation_id
  return retry ? `${id}-retry-1` : id
}
const transitionAttempt = (input: JiraTransition, operation_id: string): JiraTransition =>
  ({ ...input, operation_id, evidence: input.evidence + `\nOperation: ${operation_id}` })
const cardState = ({ status, assignee_id, owner }: JiraWorkCard): CardState => ({ status, assignee_id, owner })

function plan(event: StatusEvent, card: JiraWorkCard, existing: ReviewNote | undefined, recorded: boolean, followOnStart: boolean): Step[] | string {
  if (['Done', 'Canceled'].includes(card.status)) return 'terminal-card'
  const review = card.status === 'Ready for Review'
  const replacement = review && event.target === 'Ready for Review' && !!event.head &&
    existing?.current !== undefined && existing.current !== event.head
  if (card.status === event.target && !replacement) return 'already-at-target'
  if (event.target === 'Ready for Review') {
    if (!event.head) return 'review-head-unverified'
    if (existing?.interveningInstruction || existing?.current !== event.head && (recorded || existing?.heads.has(event.head))) return 'review-note-needs-attention'
  }
  const queuedFrom = { Backlog: 'Fast-track', 'To Do': 'Queue' } as const
  const queue = queuedFrom[card.status as keyof typeof queuedFrom]
  const active = card.status === 'In Progress'
  if (event.target === 'Ready for Review' ? !active && !replacement : !queue && card.status !== 'Queued') return 'preserve-current-status'
  if ((queue || card.status === 'Queued') && !card.description.trim()) {
    return 'missing-queue-or-start-instructions'
  }
  if (card.blocker === undefined) return 'current-blocker-unreadable'
  if (card.blocker && !followOnStart) return 'preserve-current-blocker'

  const steps: Step[] = []
  const base = { card_id: card.id }
  const edit = (label: string, input: Omit<JiraEdit, 'kind' | 'operation_id' | 'card_id'>) => {
    steps.push({ ...base, kind: 'jira_edit', operation_id: `edit-${label}`, ...input })
  }
  const move = (verb: typeof linearVerbs[number]) => {
    const transition = { ...base, operation_id: '', verb, evidence: event.evidence }
    const destination = jiraTransitionDestination(transition)!
    steps.push({ ...transition, operation_id: destination.toLowerCase().replaceAll(' ', '-') })
  }

  if (!card.owner && !replacement) edit('owner', { owner: event.owner })
  if (queue) move(queue)
  if (event.target === 'In Progress') move('Start')
  if (event.target === 'Ready for Review') {
    if (existing?.current !== event.head) {
      edit('review', { ...(replacement ? {} : { assignee: reviewer }), note: `Will: merge ${event.pull} head ${event.head}` })
    }
    if (!replacement) move('Submit for Review')
  }
  return steps
}

async function loadState(file: string): Promise<Record<string, Checkpoint>> {
  try {
    const data: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid TSW sync state')
    return data as Record<string, Checkpoint>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

function confirms(pending: Pending, card: JiraWorkCard, changes: JiraTrackedChange[]) {
  const { input, before } = pending
  const edit = isEdit(input)
  const status = edit ? before.status : jiraTransitionDestination(input)
  const owner = edit && input.owner !== undefined ? input.owner : before.owner
  const writesAssignee = edit && input.assignee !== undefined
  if (card.status !== status || card.owner !== owner || !writesAssignee && card.assignee_id !== before.assignee_id) return false
  if (edit && writesAssignee && (card.assignee !== input.assignee || Boolean(card.assignee_id) !== Boolean(input.assignee))) return false
  if (!edit && input.verb === 'Block' && (!isDeepStrictEqual(card.blocker, input.blocker) || card.due_date !== input.next_check_in)) return false
  // Every status or assignee change since the baseline must be explained by
  // this operation. A change followed by a reversal still protects the card.
  const expected = edit
    ? before.assignee_id === card.assignee_id ? [] : [{ field: 'assignee', from: before.assignee_id, to: card.assignee_id, byService: true }]
    : [{ field: 'status', from: before.status, to: status, byService: true }]
  return isDeepStrictEqual(changes.map(({ occurredAt: _occurredAt, entryId: _entryId, ...change }) => change), expected)
}

const lastStatusChange = (changes: JiraTrackedChange[]) => [...changes].reverse().find(change => change.field === 'status')

function statusVersion(changes: JiraTrackedChange[], previous?: string) {
  const change = lastStatusChange(changes)
  return change ? `${change.occurredAt ?? ''}:${change.entryId}` : previous
}

const attemptEndingTransitions = [
  'Park', 'Dequeue', 'Deprioritize', 'Stop and Requeue', 'Return for Preparation',
  'Reject Review', 'Verification Failed', 'Release Rejected', 'Reopen', 'Answer Decision', 'Resolve Wait',
] as const

function lastAttemptEndingChange(changes: JiraTrackedChange[]) {
  return [...changes].reverse().find(change => change.field === 'status' &&
    attemptEndingTransitions.some(verb => {
      const [from, to] = jiraTransitions[verb]
      return from.some(status => status === change.from) && to.some(status => status === change.to)
    }))
}

function supersededStart(event: StatusEvent, ownerStatusAt: Checkpoint['ownerStatusAt']) {
  return event.target === 'In Progress' && event.spawnedAt !== undefined && ownerStatusAt !== undefined &&
    (ownerStatusAt === null || ownerStatusAt >= event.spawnedAt)
}

function identify(step: Step, event: StatusEvent, status: string, version?: string): Step {
  const identity = createHash('sha256').update(JSON.stringify([step.card_id, event.target, event.id, status, version])).digest('hex')
  return { ...step, operation_id: `tsw-${identity}-${step.operation_id}` }
}

/** One bounded TSW pass. The JSON checkpoint records the Jira change-history
 * position after each confirmed write, including intermediate workflow steps. */
export async function runTswStatusSync(fleet: SourceSnapshot['fleet'], options: Options) {
  const now = options.now ?? Date.now
  const { jira, apply, stateFile } = options
  const audits: StatusAudit[] = []
  const plans: Array<{ event: StatusEvent; from?: string; steps?: Step[] }> = []
  const allowed = (key: string) => !options.cards || options.cards.includes(key)
  const audit = async (key: string | null, result: string, details: Partial<StatusAudit> = {}) => {
    const entry = { provider: 'jira' as const, time: new Date(now()).toISOString(), cardId: key, result, ...details }
    await options.audit(entry)
    audits.push(entry)
  }
  if (apply && (!Number.isInteger(options.maxCards) || options.maxCards! < 1 || options.maxCards! > 5)) {
    throw new Error('--apply requires --max-cards between 1 and 5')
  }
  const unlock = apply && jira ? await acquireLock(`${stateFile}.lock`) : undefined
  let processed = 0
  let stopped = false
  try {
    const state = jira ? await loadState(stateFile) : {}
    const { events, findings } = collectTswEvents(fleet, now())
    for (const finding of findings) if (!finding.key || allowed(finding.key)) {
      await audit(finding.key ?? null, finding.reason, { home: finding.home, task: finding.task })
    }
    const conflicts = new Set(findings.filter(finding => finding.reason === 'conflicting-card-declarations').map(finding => finding.key))
    const arbitrate = async (key: string, subjects: StatusEvent[][]) => {
      const result = arbitrateTswEvents(key, subjects, conflicts.has(key))
      for (const candidate of result.competing) await audit(key, 'competing-task-events', { home: candidate.home, task: candidate.task })
      return result.events
    }
    if (!jira) {
      for (const [key, subjects] of events) {
        if (!allowed(key)) continue
        const [event] = await arbitrate(key, subjects)
        if (!event) continue
        plans.push({ event })
        await audit(event.key, 'tsw-jira-unconfigured', { home: event.home, task: event.task, eventId: event.id })
      }
      return { plans, audits, stopped: false }
    }
    const save = async (key: string, value: Checkpoint) => {
      state[key] = value
      const temporary = `${stateFile}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600 })
      await rename(temporary, stateFile)
    }
    const repairs = Object.entries(state).flatMap(([key, checkpoint]) =>
      (checkpoint.noteRepairs ?? []).map(repair => ({ key, repair })))
      .sort((a, b) => (a.repair.queuedAt ?? 0) - (b.repair.queuedAt ?? 0))
    let lastQueuedAt = repairs.at(-1)?.repair.queuedAt ?? 0
    if (apply) {
      for (const { key, repair } of repairs.filter(({ key }) => allowed(key)).slice(0, options.maxCards!)) {
        const checkpoint = state[key]!
        const { operation_id: operationId } = repair.input
        const result = await (async () => {
          const card = await jira.readTswCard(key)
          if (card.id !== checkpoint.cardId || card.id !== repair.input.card_id) return { outcome: 'issue-identity-changed', dispatched: false }
          return jira.repairTransitionAudit(repair.input, repair.actor)
        })().catch(() => undefined)
        const repaired = result?.outcome === 'saved'
        const skipReason = result?.outcome === 'issue-identity-changed' || result?.outcome === 'card-canceled' ? result.outcome : undefined
        const attempts = repair.attempts + Number(result?.dispatched === true)
        const abandoned = !!skipReason || attempts >= noteRepairLimit
        if (!repaired && !abandoned && attempts === repair.attempts) {
          await audit(key, 'note-repair-pending', { operationId })
          continue
        }
        const noteRepairs = checkpoint.noteRepairs!.flatMap(entry =>
          entry !== repair ? [entry] : repaired || abandoned ? [] : [{ ...entry, attempts }])
        await save(key, { ...checkpoint, noteRepairs })
        await audit(key, repaired ? 'note-repaired' : abandoned ? 'note-repair-abandoned' : 'note-repair-pending', {
          operationId, ...(skipReason && { detail: skipReason }),
        })
      }
    }
    for (const [key, checkpoint] of Object.entries(state)) {
      if (!events.has(key) && checkpoint.pending) events.set(key, [])
    }
    const canStartFollowOn = async (card: JiraWorkCard) => {
      if (card.status !== 'Queued' || card.blocker?.type !== 'Jira' || !card.follow_on || !jira.followOnPickup) return false
      const pickup = await jira.followOnPickup(card.id, card.follow_on.operation_id)
      return pickup.state === 'ready'
    }
    for (const [key, subjects] of events) {
      const candidates = subjects.flat()
      const previous = state[key]
      let event = candidates.find(candidate => candidate.id === previous?.pending?.eventId) ?? candidates[0]
      let eventId = event?.id ?? previous?.pending?.eventId ?? ''
      const log = (result: string, operationId?: string, detail?: string) =>
        audit(key, result, { home: event?.home, task: event?.task, eventId, operationId, detail })
      if (!allowed(key)) continue
      if (apply && processed >= options.maxCards!) { await log('batch-limit'); continue }
      let card: JiraWorkCard
      try {
        card = await jira.readTswCard(key)
        if (['Done', 'Canceled'].includes(card.status) && !previous?.pending) { await log('terminal-card'); continue }
        if (previous && previous.cardId !== card.id) { await log('issue-identity-changed'); continue }
        let history = await jira.statusHistory(card.id, previous?.cursor)
        let checkpoint: Checkpoint = previous ?? { cardId: card.id, cursor: history.cursor, eventId, completed: [] }
        const clearedOwnerEvent = async (pending: Pending | undefined) => {
          if (card.owner !== null || card.id !== checkpoint.cardId) return
          const change = history.changes.filter(change => change.field === 'owner').at(-1)
          if (!change?.from || change.to !== null) return
          const input = pending?.input
          if (pending && input && isEdit(input) && change.from === input.owner &&
              await jira.writeDispatched(pending.actor, attemptId(pending))) return pending.eventId
          if (checkpoint.target === 'In Progress' && checkpoint.completed.some(operation => operation.endsWith('-edit-owner'))) {
            return checkpoint.eventId
          }
        }
        const recordOwnerClear = (id: string) => [...new Set([
          ...checkpoint.clearedOwnerEvents ?? [], ...(candidates.find(candidate => candidate.id === id)?.startIds ?? [id]),
        ])]
        const preservesClearedOwner = (candidate: StatusEvent, current: JiraWorkCard) => current.owner === null &&
          (candidate.startIds ?? [candidate.id]).some(id => checkpoint.clearedOwnerEvents?.includes(id))
        const pendingAtStart = checkpoint.pending
        const clearedEvent = await clearedOwnerEvent(pendingAtStart)
        history = { ...history, changes: history.changes.filter(change => change.field !== 'owner') }
        if (clearedEvent || history.changes.length && (!pendingAtStart || !obsoleteStep(pendingAtStart) && !confirms(pendingAtStart, card, history.changes))) {
          const { pending, ...prior } = checkpoint
          const handledEvents = new Set(prior.handledEvents)
          if (prior.completed.length && prior.target === 'Ready for Review') handledEvents.add(prior.eventId)
          const override = lastAttemptEndingChange(history.changes)
          const ownerStatusAt = override ? override.occurredAt : prior.ownerStatusAt
          if (override) {
            for (const candidate of candidates) {
              if (supersededStart(candidate, ownerStatusAt) || candidate.target === 'In Progress' &&
                  candidate.spawnedAt === undefined && (!previous || candidate.id === prior.eventId)) handledEvents.add(candidate.id)
            }
          }
          if (pending?.target === 'Ready for Review') handledEvents.add(pending.eventId)
          if (clearedEvent) {
            handledEvents.add(clearedEvent)
            await log('preserve-current-owner', pendingAtStart && attemptId(pendingAtStart))
          }
          checkpoint = { ...prior, cursor: history.cursor, statusVersion: statusVersion(history.changes, prior.statusVersion),
            ownerStatusAt, preserveAssignee: prior.preserveAssignee || history.changes.some(change => change.field === 'assignee'),
            handledEvents: [...handledEvents],
            clearedOwnerEvents: clearedEvent ? recordOwnerClear(clearedEvent) : prior.clearedOwnerEvents }
          history = { ...history, changes: [] }
          if (apply) await save(key, checkpoint)
        }

        let resumed = false
        // A resumed operation may confirm its original write. If a newer source
        // event arrived, it may not issue the older operation's mutation.
        const execute = async (pending: Pending): Promise<boolean | 'replan'> => {
          const { input: original, actor } = pending
          const obsolete = obsoleteStep(pending)
          const activeId = attemptId(pending)
          const operation_id = obsolete && pending.retry && !await jira.writeDispatched(actor, activeId)
            ? attemptId({ ...pending, retry: false }) : activeId
          const reference = `\nOperation: ${operation_id}`
          const input = isEdit(original)
            ? { ...original, operation_id, ...(original.note && { note: original.note + reference }) }
            : transitionAttempt(original, operation_id)
          const alreadyChanged = history.changes.length > 0 &&
            !(pending.retry && isEdit(input) && confirms(pending, card, history.changes))
          const expected = { ...cardState(card), updated_at: card.updated_at, id: card.id, key: card.key }
          const editingOwner = isEdit(input) && input.owner !== undefined
          const startStep = isEdit(input)
            ? editingOwner && (pending.target === 'In Progress' || pending.before.status !== 'In Progress')
            : input.verb === 'Start' || input.verb === 'Fast-track' || input.verb === 'Queue'
          const ownerChanged = (current: JiraWorkCard) => editingOwner && current.owner !== pending.before.owner
          const submitting = !isEdit(input) && input.verb === 'Submit for Review'
          const writingReview = isEdit(original) && original.operation_id.endsWith('-edit-review')
          const reviewerId = submitting && !alreadyChanged && event?.id === pending.eventId
            ? await jira.findAssignableAccount(card.id, reviewer) : null
          let reviewerBlocked = false
          let missingEvidence: string | undefined
          const sourceIsCurrent = () => !!event && (!event.expiresAt || Date.parse(event.expiresAt) > now())
          const liveStart = () => event?.target === 'In Progress' && pending.eventId === event.id && sourceIsCurrent()
          const dropPending = async () => {
            const { pending: _pending, ...prior } = checkpoint
            checkpoint = prior
            await save(key, checkpoint)
          }
          if (obsolete && !await jira.writeDispatched(actor, operation_id)) {
            await dropPending()
            await log('obsolete-coordinator-step', operation_id)
            return true
          }
          const replayBlocked = ownerChanged(card) ? 'preserve-current-owner'
            : startStep && !liveStart() ? 'start-worker-evidence-missing' : undefined
          if (replayBlocked && !await jira.writeDispatched(actor, operation_id)) {
            await dropPending()
            await log(replayBlocked, operation_id)
            return true
          }
          const cardIsCurrent = (current: JiraWorkCard) => isDeepStrictEqual(expected,
            { ...cardState(current), updated_at: current.updated_at, id: current.id, key: current.key })
          const guard = async (current: JiraWorkCard) => {
            if (obsolete) throw new JiraWorkInputError('Obsolete coordinator operations are readback only')
            if (ownerChanged(current)) {
              missingEvidence = 'preserve-current-owner'
              throw new JiraWorkInputError('The Jira Owner changed since the edit was planned')
            }
            if (startStep && !liveStart()) {
              missingEvidence = 'start-worker-evidence-missing'
              throw new JiraWorkInputError('Start requires current activity for the linked worker')
            }
            if (alreadyChanged || !event || pending.eventId !== event.id || !sourceIsCurrent() ||
              ['Done', 'Canceled'].includes(current.status) || !cardIsCurrent(current)) {
              throw new JiraWorkInputError('TSW source or Jira ticket changed before the planned write')
            }
            if (!isEdit(input) && input.verb === 'Start' && current.blocker) {
              const verified = await canStartFollowOn(current)
              if (!liveStart()) {
                missingEvidence = 'start-worker-evidence-missing'
                throw new JiraWorkInputError('Start requires current activity for the linked worker')
              }
              if (!verified) {
                missingEvidence = 'preserve-current-blocker'
                throw new JiraWorkInputError('The current automatic Jira Queue cycle could not be verified')
              }
            }
            if (preservesClearedOwner(event, current)) {
              missingEvidence = 'preserve-current-owner'
              throw new JiraWorkInputError('The Jira Owner was cleared for this worker attempt')
            }
            const hasReviewer = (latest: JiraWorkCard) => !!reviewerId && latest.assignee_id === reviewerId && latest.assignee === reviewer
            if (submitting && !hasReviewer(current)) {
              reviewerBlocked = true
              throw new JiraWorkInputError('TSW review requires the exact reviewer assignment')
            }
            if (submitting || writingReview) {
              const reviewNote = event.target === 'Ready for Review' ? await jira.tswReviewNote(current.id, event.pull) : undefined
              if (event.target !== 'Ready for Review' || !event.head || reviewNote?.interveningInstruction ||
                  reviewNote?.current !== event.head && (submitting || reviewNote?.heads.has(event.head) ||
                    (reviewNote?.comment ?? null) !== (pending.reviewComment ?? null))) {
                missingEvidence = 'review-note-needs-attention'
                throw new JiraWorkInputError('The current exact-head coordinator note needs attention')
              }
              const latest = await jira.readTswCard(key)
              if (!sourceIsCurrent() || !cardIsCurrent(latest) || submitting && !hasReviewer(latest)) {
                throw new JiraWorkInputError('TSW source or Jira ticket changed during review note verification')
              }
            }
          }
          await log('write-planned', input.operation_id, 'evidence' in input ? input.evidence : undefined)
          const result = isEdit(input) ? await jira.edit(input, actor, guard) : await jira.transition(input, actor, guard, true)
          card = await jira.readTswCard(key)
          history = await jira.statusHistory(card.id, checkpoint.cursor)
          const clearedEvent = await clearedOwnerEvent(pending)
          if (clearedEvent) {
            checkpoint = { ...checkpoint, handledEvents: [...new Set([...checkpoint.handledEvents ?? [], clearedEvent])],
              clearedOwnerEvents: recordOwnerClear(clearedEvent) }
            await dropPending()
            await log('preserve-current-owner', operation_id)
            return 'replan'
          }
          history = { ...history, changes: history.changes.filter(change => change.field !== 'owner') }
          const outcome = result as { outcome: string; code?: string; message?: string; card_id?: string }
          if (isEdit(input) && input.owner !== undefined && card.owner !== null &&
              card.owner !== pending.before.owner && card.owner !== input.owner &&
              card.id === checkpoint.cardId && !history.changes.length && await jira.writeDispatched(actor, operation_id)) {
            await dropPending()
            await log('preserve-current-owner', operation_id)
            return 'replan'
          }
          if (missingEvidence) {
            const replanOwner = missingEvidence === 'preserve-current-owner'
            const noteHold = missingEvidence === 'review-note-needs-attention'
            const originalDidNotLand = noteHold && pending.retry &&
              await jira.writeDispatched(actor, attemptId({ ...pending, retry: false })) &&
              card.id === checkpoint.cardId && !history.changes.length && card.status === pending.before.status
            const undispatched = (startStep || replanOwner || noteHold && (!pending.retry || originalDidNotLand)) &&
              !await jira.writeDispatched(actor, operation_id)
            if (undispatched) {
              if (submitting && noteHold) checkpoint = { ...checkpoint, reviewNotes: [...new Set([...checkpoint.reviewNotes ?? [], pending.eventId])] }
              await dropPending()
            }
            await log(missingEvidence, input.operation_id)
            stopped = true
            return false
          }
          const attempts = (pending.rejectedAttempts ?? 0) + 1 + Number(!!pending.retry)
          if (!obsolete && outcome.code === 'jira-unavailable' && outcome.card_id === undefined) {
            const { pending: _pending, ...prior } = checkpoint
            checkpoint = { ...prior, rejectedSteps: { ...prior.rejectedSteps, [original.operation_id]: attempts } }
            await save(key, checkpoint)
            await log(attempts >= stepAttemptLimit ? 'rejected-cap-reached' : 'write-rejected', operation_id, outcome.message)
            stopped = true
            return false
          }
          const verified = outcome.outcome === 'saved' && !outcome.message
          const missingNote = !isEdit(input) && (outcome.code === 'unconfirmed' || outcome.outcome === 'saved' && !!outcome.message)
          if ((verified || missingNote) && card.id === checkpoint.cardId && confirms(pending, card, history.changes)) {
            const { pending: _pending, ...prior } = checkpoint
            const appliedEvents = new Set(prior.appliedEvents)
            if (prior.eventId !== pending.eventId && prior.completed.length && prior.target === 'Ready for Review') appliedEvents.add(prior.eventId)
            const target = pending.target ?? (event?.id === pending.eventId ? event.target : undefined)
            if (card.status === target) appliedEvents.add(pending.eventId)
            if (missingNote) lastQueuedAt = Math.max(now(), lastQueuedAt + 1)
            checkpoint = { ...prior, cursor: history.cursor, eventId: pending.eventId, target,
              reviewNotes: isEdit(original) && /-edit-review$/.test(original.operation_id)
                ? [...new Set([...prior.reviewNotes ?? [], pending.eventId])] : prior.reviewNotes,
              appliedEvents: [...appliedEvents].slice(-50),
              statusVersion: statusVersion(history.changes, prior.statusVersion),
              noteRepairs: missingNote ? [...(prior.noteRepairs ?? []), { input, actor, attempts: 0, queuedAt: lastQueuedAt }] : prior.noteRepairs,
              completed: [...(checkpoint.eventId === pending.eventId ? checkpoint.completed : []), original.operation_id] }
            await save(key, checkpoint)
            await log(missingNote ? 'landed-note-pending' : obsolete ? 'obsolete-coordinator-step-confirmed' : 'verified', input.operation_id, outcome.message)
            return true
          }
          if (obsolete) {
            await dropPending()
            await log('obsolete-coordinator-step-unresolved', operation_id)
            return false
          }
          const safeRetry = !history.changes.length && isDeepStrictEqual(cardState(card), pending.before) ||
            isEdit(input) && confirms(pending, card, history.changes)
          const atDestination = !isEdit(input) && card.status === jiraTransitionDestination(input)
          if (!atDestination && !history.changes.length && card.id === checkpoint.cardId) {
            if (pending.eventId !== event?.id || outcome.outcome === 'not-saved' && !pending.retry) {
              await dropPending()
              if (pending.eventId !== event?.id) return true
            }
          }
          if (outcome.code === 'unconfirmed' && !pending.retry && attempts < stepAttemptLimit && safeRetry && card.id === checkpoint.cardId &&
            event?.id === pending.eventId && (!event.expiresAt || Date.parse(event.expiresAt) > now())) {
            const unconfirmed = (pending.unconfirmed ?? 0) + 1
            const retry = unconfirmed >= 2
            const next = { ...pending, unconfirmed, retry }
            checkpoint = { ...checkpoint, pending: next }
            await save(key, checkpoint)
            if (retry) {
              await log('dispatch-retry', attemptId(next))
              return execute(next)
            }
          }
          const reason = reviewerBlocked ? 'reviewer-blocked' : outcome.outcome === 'saved' && outcome.message ? 'unconfirmed-evidence'
            : history.changes.length ? 'unconfirmed-status-or-assignee-change' : outcome.outcome
          await log(reason, input.operation_id, outcome.message)
          stopped = true
          return false
        }

        const handled = (id: string) => checkpoint.handledEvents?.includes(id) || checkpoint.appliedEvents?.includes(id)
        const remaining = (candidate: StatusEvent, steps: Step[]) => steps.filter(step => checkpoint.eventId !== candidate.id ||
          !checkpoint.completed.includes(identify(step, candidate, card.status, checkpoint.statusVersion).operation_id))
        const capped = (candidate: StatusEvent, step: Step) => {
          const id = identify(step, candidate, card.status, checkpoint.statusVersion).operation_id
          return (checkpoint.rejectedSteps?.[id] ?? 0) >= stepAttemptLimit ? id : undefined
        }
        const select = async () => {
          const eligible = subjects.map(subject => subject.filter(candidate =>
            !handled(candidate.id) && !supersededStart(candidate, checkpoint.ownerStatusAt)))
          for (const candidate of candidates) {
            if (handled(candidate.id) || supersededStart(candidate, checkpoint.ownerStatusAt)) {
              await audit(key, 'event-already-applied', { home: candidate.home, task: candidate.task, eventId: candidate.id })
            }
          }
          if (['Backlog', 'To Do', 'Queued'].includes(card.status)) {
            const starts = eligible.map(subject => subject.filter(candidate => candidate.target === 'In Progress'))
            if (starts.some(subject => subject.length)) return arbitrate(key, starts)
          }
          return arbitrate(key, eligible)
        }
        let selected = await select()
        event = selected.find(candidate => candidate.id === checkpoint.pending?.eventId) ?? selected[0]
        eventId = event?.id ?? checkpoint.pending?.eventId ?? ''

        if (checkpoint.pending) {
          if (!apply) { await log('pending-write-needs-confirmation', attemptId(checkpoint.pending)); continue }
          if (!resumed) processed++
          resumed = true
          if (await execute(checkpoint.pending) === false) continue
          selected = await select()
        }
        for (const candidate of selected) {
          event = candidate
          eventId = candidate.id
          if (handled(eventId)) {
            await log('event-already-applied')
            continue
          }
          if (preservesClearedOwner(event, card)) {
            await log('preserve-current-owner')
            continue
          }
          const existing = event.target === 'Ready for Review' && event.head
            ? await jira.tswReviewNote(card.id, event.pull) : undefined
          if (apply && event.target === 'Ready for Review' && event.head && existing?.heads.has(event.head) &&
              !checkpoint.reviewNotes?.includes(eventId)) {
            checkpoint = { ...checkpoint, reviewNotes: [...checkpoint.reviewNotes ?? [], eventId] }
            await save(key, checkpoint)
          }
          const recorded = checkpoint.reviewNotes?.includes(eventId) ||
            checkpoint.eventId === eventId && checkpoint.completed.some(operation => operation.endsWith('-edit-review'))
          const followOnStart = event.target === 'In Progress' && await canStartFollowOn(card)
          const proposed = plan(event, card, existing, !!recorded, followOnStart)
          if (typeof proposed === 'string') {
            await log(proposed)
            continue
          }
          const steps = remaining(event, proposed)
          const [next] = steps
          if (!next) { await log('event-already-applied'); continue }
          if (event.target === 'Ready for Review' && card.status !== event.target) {
            const reviewerId = await jira.findAssignableAccount(card.id, reviewer)
            if (!reviewerId || (checkpoint.preserveAssignee || card.assignee_id) && card.assignee_id !== reviewerId) {
              await log('reviewer-blocked')
              continue
            }
          }
          const cappedOperation = capped(event, next)
          if (cappedOperation) {
            await log('rejected-cap-reached', cappedOperation)
            continue
          }
          plans.push({ event, from: card.status, steps: steps.map(step => identify(step, candidate, card.status, checkpoint.statusVersion)) })
          if (!apply) {
            await audit(key, 'planned', { home: event.home, task: event.task, eventId, from: card.status, target: event.target,
              transitions: steps.flatMap(step => isEdit(step) ? [] : [step.verb]) })
            break
          }
          if (!resumed) processed++
          for (const step of steps) {
            const input = identify(step, event, card.status, checkpoint.statusVersion)
            const rejectedAttempts = checkpoint.rejectedSteps?.[input.operation_id] ?? 0
            if (rejectedAttempts >= stepAttemptLimit) {
              await log('rejected-cap-reached', input.operation_id)
              stopped = true
              break
            }
            const pending = { eventId, target: event.target, input, actor: event.actor, before: cardState(card), rejectedAttempts,
              ...(isEdit(input) && input.operation_id.endsWith('-edit-review') && { reviewComment: existing?.comment ?? null }) }
            checkpoint = { ...checkpoint, cursor: history.cursor, pending }
            history = { ...history, changes: [] }
            await save(key, checkpoint)
            if (await execute(pending) !== true) break
          }
          break
        }
      } catch {
        // Transport errors and project mismatch can carry remote details. Keep
        // this audit safe while allowing other independently verified cards.
        await log('tsw-read-or-write-unavailable')
        stopped ||= apply
      }
    }
    if (jira.followOnCandidates && jira.queueFollowOn && (!apply || processed < options.maxCards!)) {
      let candidates: Awaited<ReturnType<JiraWork['followOnCandidates']>> = []
      try { candidates = await jira.followOnCandidates('To Do', options.cards) }
      catch {
        await audit(null, 'follow-on-census-unavailable')
        stopped ||= apply
      }
      for (const candidate of candidates) {
        if (apply && processed >= options.maxCards!) break
        try {
          const outcome = await jira.queueFollowOn(candidate, apply)
          if (outcome.result !== 'follow-on-withheld' && outcome.result !== 'follow-on-rejected') processed++
          if (apply && (outcome.result === 'follow-on-rejected' || outcome.result === 'follow-on-unconfirmed')) stopped = true
          await audit(candidate.key, outcome.result, { operationId: outcome.operationId, detail: outcome.detail, from: 'To Do', target: 'Queued',
            ...(['follow-on-planned', 'follow-on-queued'].includes(outcome.result) ? { transitions: ['Queue'] } : {}) })
        } catch {
          await audit(candidate.key, 'follow-on-read-or-write-unavailable')
          stopped ||= apply
        }
      }
    }
  } finally { await unlock?.() }
  return { plans, audits, stopped }
}
