import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import type { SourceSnapshot } from '../server/reconciliation'
import { JiraCommentBudgetExceeded, type JiraHistoryCursor, type JiraTrackedChange, type JiraWork, type JiraWorkCard } from '../server/reconciliation/jiraWork'
import { jiraTransitions, jiraTransitionDestination, JiraWorkInputError, type JiraEdit, type JiraTransition } from '../server/reconciliation/jiraWorkRules'
import { acquireLock } from '../server/infra/lock'
import { arbitrateTswEvents, collectTswEvents, isSideState, type StatusEvent } from './tswStatusEvents'

type ReviewNote = Awaited<ReturnType<JiraWork['tswReviewNote']>>
type ReleaseNoteRead = Awaited<ReturnType<JiraWork['tswReleaseNote']>>
type ReleaseNote = NonNullable<ReleaseNoteRead>
type Step = JiraTransition | JiraEdit
type CardState = Pick<JiraWorkCard, 'status' | 'assignee_id' | 'owner'>
type Pending = { eventId: string; target?: StatusEvent['target'] | 'Done'; input: Step; actor: string; before: CardState; releaseNote?: ReleaseNote; unconfirmed?: number; retry?: boolean; rejectedAttempts?: number }
type NoteRepair = { input: JiraTransition; actor: string; attempts: number; queuedAt?: number }
type Checkpoint = { cardId: string; cursor: JiraHistoryCursor; eventId: string; target?: Pending['target']; completed: string[]; pending?: Pending; noteRepairs?: NoteRepair[]; statusVersion?: string; ownerStatusAt?: number | null; preserveAssignee?: boolean; rejectedSteps?: Record<string, number>; handledEvents?: string[]; appliedEvents?: string[]; reviewNotes?: string[]; decisionQuestions?: Record<string, string> }
type StatusAudit = { provider: 'jira'; time: string; cardId: string | null; result: string; home?: string; task?: string; eventId?: string; operationId?: string; detail?: string; from?: string; target?: StatusEvent['target']; transitions?: JiraTransition['verb'][] }
type Options = {
  jira?: Pick<JiraWork, 'readTswCard' | 'statusHistory' | 'tswReviewNote' | 'tswReleaseNote' | 'edit' | 'transition' | 'findAssignableAccount' | 'repairTransitionAudit' | 'offersTransition' | 'writeDispatched' | 'hasTransitionAudit'>
  apply: boolean; maxCards?: number; cards?: string[]; stateFile: string
  audit: (entry: StatusAudit) => Promise<void>
  now?: () => number
}

const linearVerbs = ['Fast-track', 'Queue', 'Start', 'Submit for Review'] as const
const releaseStatus = 'Waiting for Prod Release'
const protectedReleaseStatuses = ['Decision', 'Waiting For', 'Verify in Prod']
const noteRepairLimit = 3
const stepAttemptLimit = 3
const reviewer = 'William Gathright'
const isEdit = (step: Step): step is JiraEdit => 'kind' in step
const isReleaseStep = (input: Step) => !isEdit(input) && (input.verb === 'Release Ready' || input.verb === 'Accept Review')
function attemptId({ input, retry, rejectedAttempts = 0 }: Pending) {
  const id = rejectedAttempts ? `${input.operation_id}-attempt-${rejectedAttempts + 1}` : input.operation_id
  return retry ? `${id}-retry-1` : id
}
const transitionAttempt = (input: JiraTransition, operation_id: string): JiraTransition =>
  ({ ...input, operation_id, evidence: input.evidence + `\nOperation: ${operation_id}` })
const cardState = ({ status, assignee_id, owner }: JiraWorkCard): CardState => ({ status, assignee_id, owner })

function planDecision(event: Extract<StatusEvent, { target: 'Decision' }>, card: JiraWorkCard, stagedId?: string): Step[] | string {
  if (!card.decision_questions) return 'current-decision-questions-unreadable'
  const base = { card_id: card.id }
  const steps: Step[] = []
  if (stagedId) {
    const staged = card.decision_questions.find(item => item.id === stagedId)
    if (staged?.question !== event.question || staged.answer !== undefined || card.assignee !== reviewer) return 'preserve-current-decision'
  } else {
    const used = new Set(card.decision_questions.map(item => item.id))
    let index = 1
    while (used.has(`D${index}`)) index++
    steps.push({ ...base, kind: 'jira_edit', operation_id: 'edit-decision', assignee: reviewer,
      ...(!card.owner && { owner: event.owner }), add_questions: [{ id: `D${index}`, question: event.question }] })
  }
  if (card.status !== event.target) steps.push({ ...base, verb: 'Request Decision', operation_id: 'decision', evidence: event.evidence })
  return steps
}

function plan(event: StatusEvent, card: JiraWorkCard, existing: ReviewNote | undefined, recorded: boolean, stagedId?: string, releaseNote?: ReleaseNote): Step[] | string {
  if (['Done', 'Canceled'].includes(card.status)) return 'terminal-card'
  if (event.target === 'Decision') return planDecision(event, card, stagedId)
  if (event.target === 'Waiting For') {
    if (card.status === event.target) return 'already-at-target'
    if (card.blocker === undefined) return 'current-blocker-unreadable'
    if (card.blocker && !isDeepStrictEqual(card.blocker, event.blocker)) return 'preserve-current-blocker'
    return [
      ...(!card.owner ? [{ card_id: card.id, kind: 'jira_edit' as const, operation_id: 'edit-owner', owner: event.owner }] : []),
      { card_id: card.id, operation_id: 'waiting-for', verb: 'Block', blocker: event.blocker, next_check_in: event.next_check_in, evidence: event.evidence },
    ]
  }
  const review = card.status === 'Ready for Review'
  const replacement = review && event.target === 'Ready for Review' && !!event.head &&
    existing?.current !== undefined && existing.current !== event.head
  if (card.status === event.target && !replacement) return 'already-at-target'
  if (event.target === releaseStatus) {
    if (protectedReleaseStatuses.includes(card.status)) return 'preserve-current-status'
    if (card.blocker === undefined) return 'current-blocker-unreadable'
    if (card.blocker) return 'preserve-current-blocker'
    if (!releaseNote) return 'release-evidence-missing'
    if (card.status !== 'In Progress' && !review) return 'preserve-current-status'
    return [{ card_id: card.id, operation_id: 'waiting-for-prod-release', verb: review ? 'Accept Review' : 'Release Ready',
      evidence: `${event.evidence}\nMerge SHA: ${releaseNote.sha}\nDEV acceptance and owed PROD check: ${card.url}?focusedCommentId=${releaseNote.id}` }]
  }
  if (event.target === 'Ready for Review') {
    if (!event.head) return 'review-head-unverified'
    if (existing?.current !== event.head && (recorded || existing?.heads.has(event.head))) return 'review-note-needs-attention'
  }
  const queuedFrom = { Backlog: 'Fast-track', 'To Do': 'Queue' } as const
  const queue = queuedFrom[card.status as keyof typeof queuedFrom]
  const active = card.status === 'In Progress'
  if (event.target === 'Ready for Review' ? !active && !replacement : !queue && card.status !== 'Queued') return 'preserve-current-status'
  if ((queue || card.status === 'Queued') && !card.description.trim()) {
    return 'missing-queue-or-start-instructions'
  }
  if (card.blocker === undefined) return 'current-blocker-unreadable'
  if (card.blocker) return 'preserve-current-blocker'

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
      const input = checkpoint.pending?.input
      const target = checkpoint.pending?.target
      if (!events.has(key) && input && (target === 'Done' || isSideState(target) || isReleaseStep(input) ||
          linearVerbs.some(verb => !isEdit(input) && input.verb === verb))) events.set(key, [])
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
        const stagedQuestions = { ...checkpoint.decisionQuestions }
        const previousTarget = () => checkpoint.target ?? candidates.find(candidate => candidate.id === checkpoint.eventId)?.target ??
          (checkpoint.pending?.eventId === checkpoint.eventId ? checkpoint.pending?.target : undefined)
        const pendingAtStart = checkpoint.pending
        if (history.changes.length && (!pendingAtStart || !confirms(pendingAtStart, card, history.changes) ||
          isSideState(pendingAtStart.target) && !await jira.writeDispatched(pendingAtStart.actor, attemptId(pendingAtStart)))) {
          const { pending, ...prior } = checkpoint
          const handledEvents = new Set(prior.handledEvents)
          const priorTarget = previousTarget()
          if (prior.completed.length && priorTarget !== 'In Progress' && !isSideState(priorTarget) && !stagedQuestions[prior.eventId]) handledEvents.add(prior.eventId)
          const override = lastAttemptEndingChange(history.changes)
          const ownerStatusAt = override ? override.occurredAt : prior.ownerStatusAt
          if (override) {
            for (const candidate of candidates) {
              if (supersededStart(candidate, ownerStatusAt) || candidate.target === 'In Progress' &&
                  candidate.spawnedAt === undefined && (!previous || candidate.id === prior.eventId)) handledEvents.add(candidate.id)
            }
          }
          if (pending) {
            const { input } = pending
            const target = pending.target ?? candidates.find(candidate => candidate.id === pending.eventId)?.target ??
              (!isEdit(input) && input.verb === 'Start' ? 'In Progress' : undefined)
            if (!isEdit(input) && (input.verb === 'Block' || input.verb === 'Request Decision')) {
              const change = history.changes.find(change => change.field === 'status')
              if (change?.byService && change.from === pending.before.status && change.to === jiraTransitionDestination(input) &&
                await jira.hasTransitionAudit(transitionAttempt(input, attemptId(pending)), pending.actor)) {
                handledEvents.add(pending.eventId)
              }
            } else if (isEdit(input) && target === 'Decision') {
              const question = input.add_questions?.[0]
              if (question && card.decision_questions?.some(item => item.id === question.id && item.question === question.question) &&
                await jira.writeDispatched(pending.actor, attemptId(pending))) {
                stagedQuestions[pending.eventId] = question.id
              }
            } else if (target !== 'Waiting For' && target !== 'In Progress') {
              handledEvents.add(pending.eventId)
            }
          }
          checkpoint = { ...prior, cursor: history.cursor, statusVersion: statusVersion(history.changes, prior.statusVersion),
            ownerStatusAt, preserveAssignee: prior.preserveAssignee || history.changes.some(change => change.field === 'assignee'),
            handledEvents: [...handledEvents], decisionQuestions: stagedQuestions }
          history = { ...history, changes: [] }
          if (apply) await save(key, checkpoint)
        }

        const releaseEvidence = async (candidate: StatusEvent, current: JiraWorkCard, recheck = false): Promise<ReleaseNoteRead> => {
          if (candidate.target !== releaseStatus || current.blocker !== null ||
              [...protectedReleaseStatuses, releaseStatus, 'Done', 'Canceled'].includes(current.status)) return
          // A DEV handoff from before a status override cannot authorize a new move.
          const after = checkpoint.ownerStatusAt === null ? Infinity : checkpoint.ownerStatusAt ?? -Infinity
          return jira.tswReleaseNote(current.id, candidate.pull, after, current.owner, recheck)
        }

        let resumed = false
        const heldReleases = new Map<string, string>()
        // A resumed operation may confirm its original write. If a newer source
        // event arrived, it may not issue the older operation's mutation.
        const execute = async (pending: Pending): Promise<boolean> => {
          const { input: original, actor } = pending
          const operation_id = attemptId(pending)
          const reference = `\nOperation: ${operation_id}`
          const input = isEdit(original)
            ? { ...original, operation_id, ...(original.note && { note: original.note + reference }) }
            : transitionAttempt(original, operation_id)
          const alreadyChanged = history.changes.length > 0 &&
            !(pending.retry && isEdit(input) && confirms(pending, card, history.changes))
          const expected = { ...cardState(card), updated_at: card.updated_at, id: card.id, key: card.key }
          const starting = !isEdit(input) && input.verb === 'Start'
          const submitting = !isEdit(input) && input.verb === 'Submit for Review'
          // Old checkpoints may confirm a dispatched completion, but cannot dispatch it.
          const legacyCompletion = pending.target === 'Done' || !isEdit(input) && jiraTransitionDestination(input) === 'Done'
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
          if (starting && !liveStart() && !await jira.writeDispatched(actor, operation_id)) {
            await dropPending()
            await log('start-worker-evidence-missing', operation_id)
            return true
          }
          const cardIsCurrent = (current: JiraWorkCard) => isDeepStrictEqual(expected,
            { ...cardState(current), updated_at: current.updated_at, id: current.id, key: current.key })
          const guard = async (current: JiraWorkCard) => {
            if (starting && !liveStart()) {
              missingEvidence = 'start-worker-evidence-missing'
              throw new JiraWorkInputError('Start requires current activity for the linked worker')
            }
            if (legacyCompletion || alreadyChanged || !event || pending.eventId !== event.id || !sourceIsCurrent() ||
              ['Done', 'Canceled'].includes(current.status) || !cardIsCurrent(current)) {
              throw new JiraWorkInputError('TSW source or Jira ticket changed before the planned write')
            }
            if (submitting && (!reviewerId || current.assignee_id !== reviewerId || current.assignee !== reviewer)) {
              reviewerBlocked = true
              throw new JiraWorkInputError('TSW review requires the exact reviewer assignment')
            }
            if (submitting && (event.target !== 'Ready for Review' || !event.head ||
                (await jira.tswReviewNote(current.id, event.pull)).current !== event.head)) {
              missingEvidence = 'review-note-needs-attention'
              throw new JiraWorkInputError('The current exact-head coordinator note needs attention')
            }
            if (isReleaseStep(input)) {
              missingEvidence = heldReleases.get(event.id)
              const evidence = missingEvidence ? null : await releaseEvidence(event, current, true).catch(error => {
                missingEvidence = error instanceof JiraCommentBudgetExceeded ? 'release-comment-budget-exhausted' : 'release-evidence-missing'
                return null
              })
              if (!pending.releaseNote || !isDeepStrictEqual(evidence, pending.releaseNote)) {
                missingEvidence ??= 'release-evidence-missing'
                throw new JiraWorkInputError('Jira DEV acceptance and owed PROD check must still be visible')
              }
              const latest = await jira.readTswCard(key)
              if (!cardIsCurrent(latest) || latest.blocker !== null || !sourceIsCurrent()) {
                missingEvidence = 'release-card-or-source-changed'
                throw new JiraWorkInputError('TSW source or Jira ticket changed during release evidence verification')
              }
            }
            if (!isEdit(input) && input.verb === 'Request Decision' && event.target === 'Decision') {
              const staged = current.decision_questions?.find(item => item.id === stagedQuestions[pending.eventId])
              if (staged?.question !== event.question || staged.answer !== undefined || current.assignee !== reviewer) {
                throw new JiraWorkInputError('The staged Jira decision or its assignee changed')
              }
            }
          }
          await log('write-planned', input.operation_id, 'evidence' in input ? input.evidence : undefined)
          const result = isEdit(input) ? await jira.edit(input, actor, guard) : await jira.transition(input, actor, guard, true)
          card = await jira.readTswCard(key)
          history = await jira.statusHistory(card.id, checkpoint.cursor)
          const outcome = result as { outcome: string; code?: string; message?: string; card_id?: string }
          if (missingEvidence) {
            const release = isReleaseStep(input)
            const undispatched = (starting || release) && !await jira.writeDispatched(actor, operation_id)
            const canReselect = release && undispatched && !pending.retry && missingEvidence !== 'release-card-or-source-changed' &&
              card.id === checkpoint.cardId && !history.changes.length && isDeepStrictEqual(cardState(card), pending.before) && sourceIsCurrent()
            if (undispatched && (!release || !pending.retry)) await dropPending()
            await log(missingEvidence, input.operation_id)
            if (canReselect) {
              heldReleases.set(pending.eventId, missingEvidence)
              return true
            }
            stopped = true
            return false
          }
          const attempts = (pending.rejectedAttempts ?? 0) + 1 + Number(!!pending.retry)
          if (outcome.code === 'jira-unavailable' && outcome.card_id === undefined) {
            const { pending: _pending, ...prior } = checkpoint
            checkpoint = { ...prior, rejectedSteps: { ...prior.rejectedSteps, [original.operation_id]: attempts } }
            await save(key, checkpoint)
            await log(attempts >= stepAttemptLimit ? 'rejected-cap-reached' : 'write-rejected', operation_id, outcome.message)
            stopped = true
            return false
          }
          const verified = outcome.outcome === 'saved' && !outcome.message
          const missingNote = !isEdit(input) && (outcome.code === 'unconfirmed' || outcome.outcome === 'saved' && !!outcome.message)
          if ((verified || missingNote) && card.id === checkpoint.cardId && confirms(pending, card, history.changes) &&
            (!isSideState(pending.target) || await jira.writeDispatched(actor, operation_id))) {
            const { pending: _pending, ...prior } = checkpoint
            const appliedEvents = new Set(prior.appliedEvents)
            const handledEvents = new Set(prior.handledEvents)
            if (prior.eventId !== pending.eventId && prior.completed.length && !isSideState(previousTarget()) && !stagedQuestions[prior.eventId]) {
              appliedEvents.add(prior.eventId)
            }
            const target = pending.target ?? (event?.id === pending.eventId ? event.target : undefined)
            if (card.status === target) {
              if (isSideState(target)) {
                if (target !== 'Waiting For' || !isEdit(original)) handledEvents.add(pending.eventId)
              } else appliedEvents.add(pending.eventId)
            }
            const questionId = target === 'Decision' && isEdit(original) ? original.add_questions?.[0]?.id : undefined
            if (questionId) stagedQuestions[pending.eventId] = questionId
            if (missingNote) lastQueuedAt = Math.max(now(), lastQueuedAt + 1)
            checkpoint = { ...prior, cursor: history.cursor, eventId: pending.eventId, target,
              reviewNotes: isEdit(original) && /-edit-review$/.test(original.operation_id)
                ? [...new Set([...prior.reviewNotes ?? [], pending.eventId])] : prior.reviewNotes,
              appliedEvents: [...appliedEvents].slice(-50),
              handledEvents: [...handledEvents],
              decisionQuestions: stagedQuestions,
              statusVersion: statusVersion(history.changes, prior.statusVersion),
              noteRepairs: missingNote ? [...(prior.noteRepairs ?? []), { input, actor, attempts: 0, queuedAt: lastQueuedAt }] : prior.noteRepairs,
              completed: [...(checkpoint.eventId === pending.eventId ? checkpoint.completed : []), original.operation_id] }
            await save(key, checkpoint)
            await log(missingNote ? 'landed-note-pending' : 'verified', input.operation_id, outcome.message)
            return true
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

        const answered = new Set(Object.entries(stagedQuestions).flatMap(([id, questionId]) =>
          card.decision_questions?.some(question => question.id === questionId && question.answer !== undefined) ? [id] : []))
        if ([...answered].some(id => !checkpoint.handledEvents?.includes(id))) {
          checkpoint = { ...checkpoint, handledEvents: [...new Set([...checkpoint.handledEvents ?? [], ...answered])] }
          if (apply) await save(key, checkpoint)
        }
        const handled = (id: string) => checkpoint.handledEvents?.includes(id) || checkpoint.appliedEvents?.includes(id)
        const remaining = (candidate: StatusEvent, steps: Step[]) => steps.filter(step => checkpoint.eventId !== candidate.id ||
          !checkpoint.completed.includes(identify(step, candidate, card.status, checkpoint.statusVersion).operation_id))
        const capped = (candidate: StatusEvent, step: Step) => {
          const id = identify(step, candidate, card.status, checkpoint.statusVersion).operation_id
          return (checkpoint.rejectedSteps?.[id] ?? 0) >= stepAttemptLimit ? id : undefined
        }
        const sideUnavailable = async (steps: Step[]) => {
          const transition = steps.find((step): step is JiraTransition => !isEdit(step))
          if (transition && !await jira.offersTransition(transition)) return 'side-state-transition-unavailable'
        }
        const releaseNotes = new Map<string, ReleaseNote>()
        const select = async () => {
          releaseNotes.clear()
          const eligible: StatusEvent[][] = []
          for (const subject of subjects) {
            const choices: StatusEvent[] = []
            for (const candidate of subject) {
              let reason: string | undefined
              let operationId: string | undefined
              if (handled(candidate.id) || supersededStart(candidate, checkpoint.ownerStatusAt)) {
                reason = 'event-already-applied'
              } else if (candidate.target === releaseStatus) {
                if (heldReleases.has(candidate.id)) continue
                try {
                  const note = await releaseEvidence(candidate, card)
                  const proposed = plan(candidate, card, undefined, false, undefined, note ?? undefined)
                  if (typeof proposed === 'string') reason = proposed
                  else if (note) releaseNotes.set(candidate.id, note)
                } catch (error) {
                  reason = error instanceof JiraCommentBudgetExceeded ? 'release-comment-budget-exhausted' : 'release-evidence-missing'
                }
              } else if (isSideState(candidate.target)) {
                const proposed = plan(candidate, card, undefined, false, stagedQuestions[candidate.id])
                if (typeof proposed === 'string') {
                  reason = proposed
                } else {
                  const steps = remaining(candidate, proposed)
                  const [next] = steps
                  operationId = next && capped(candidate, next)
                  reason = !next ? 'event-already-applied' : operationId ? 'rejected-cap-reached' : await sideUnavailable(steps)
                }
              }
              if (reason) {
                if (candidate.target === releaseStatus && (reason === 'release-evidence-missing' || reason === 'release-comment-budget-exhausted')) {
                  heldReleases.set(candidate.id, reason)
                }
                await audit(key, reason, { home: candidate.home, task: candidate.task, eventId: candidate.id, operationId })
              } else {
                choices.push(candidate)
              }
            }
            eligible.push(choices)
          }
          return arbitrate(key, eligible)
        }
        let selected = await select()
        event = selected.find(candidate => candidate.id === checkpoint.pending?.eventId) ??
          candidates.find(candidate => candidate.id === checkpoint.pending?.eventId && heldReleases.has(candidate.id)) ?? selected[0]
        eventId = event?.id ?? checkpoint.pending?.eventId ?? ''

        if (checkpoint.pending) {
          if (!apply) { await log('pending-write-needs-confirmation', attemptId(checkpoint.pending)); continue }
          if (!resumed) processed++
          resumed = true
          if (!await execute(checkpoint.pending)) continue
          selected = await select()
        }
        candidatesLoop: for (let index = 0; index < selected.length; index++) {
          const candidate = selected[index]!
          event = candidate
          eventId = candidate.id
          if (handled(eventId)) {
            await log('event-already-applied')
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
          const stagedId = stagedQuestions[eventId]
          const releaseNote = releaseNotes.get(eventId)
          const proposed = plan(event, card, existing, !!recorded, stagedId, releaseNote)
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
          const cappedOperation = !isSideState(event.target) && capped(event, next)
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
          resumed = true
          for (const step of steps) {
            const input = identify(step, event, card.status, checkpoint.statusVersion)
            const rejectedAttempts = checkpoint.rejectedSteps?.[input.operation_id] ?? 0
            if (rejectedAttempts >= stepAttemptLimit) {
              await log('rejected-cap-reached', input.operation_id)
              stopped = true
              break
            }
            const pending = { eventId, target: event.target, input, actor: event.actor, before: cardState(card), releaseNote, rejectedAttempts }
            checkpoint = { ...checkpoint, cursor: history.cursor, pending }
            history = { ...history, changes: [] }
            await save(key, checkpoint)
            if (!await execute(pending)) break
            if (heldReleases.has(eventId)) {
              selected = await select()
              index = -1
              continue candidatesLoop
            }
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
  } finally { await unlock?.() }
  return { plans, audits, stopped }
}
