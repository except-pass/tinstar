import { reviewView } from './reviews'
import { decisionCard } from './decisionCard'
import { isReviewStatus } from '../../shared/reviews'
import { releasePull } from '../../shared/releases'
import { inventoryPullState, queuePulls, type PullsRead } from '../../shared/pulls'
import type { SourceSnapshot } from './index'
import { parsePullUrl } from '../fleet/attention'
import { sourceRequests } from '../fleet/requests'
import { requestAnchor, type FirstMateRequest } from '../../shared/deskSource'
import { ageObservation, type Observation } from './observation'
import { reconcileScene } from './scene'
import { record, text } from './values'
import type { PullReadiness } from './queuePulls'
import type { NeedsWillItem } from './needsWill'
import type { ExecutionWarning } from './workflowViews'
import { deferredDecisionCard, strictlyNeedsWill } from './claimPolicy'
import { parseWaitLine } from '../../shared/waitingForPolicy'
import { requestText, isCoordinationRequest, displayRequestText } from '../../shared/requestText'

export type QueueReadiness = 'ready-now' | 'needs-readiness-verification' | 'future-or-conditional'
export const ownerActionNeedsVerification = 'A Will action tag/owner alone does not establish a concrete owner-only next action'
export const ownerActionClearedReason = 'The card has no active Will action or Will ownership.'
export interface QueueSource {
  question?: string
  generation?: string | null
  actions?: string[]
  request?: FirstMateRequest | { home: null; taskId: null; id: string; kind: 'notion-card' | 'jira-card' }
  /** Readiness and response belong to this source, never inherited from another source. */
  readiness?: QueueReadiness
  action?: string | null
  reasons?: string[]
  responseAnchor?: string
  kind: 'notion' | 'jira' | 'firstmate' | 'github'
  id: string
  field: string
  observedAt: string | null
  expiresAt: string | null
  status: Observation<unknown>['status']
  coverage: Observation<unknown>['coverage']
}
export interface QueueItem {
  currentProposalAnswerId?: string | null
  proposalHistoryComplete?: boolean
  proposals?: Array<{ answer_id: string; value: import('../../shared/decisionProposal').DecisionProposal }>
  proposal?: { answer_id: string; value: import('../../shared/decisionProposal').DecisionProposal }
  decisionResolution?: import('../../shared/workflow').StartWorkResult['decision_resolution']
  identities?: string[]
  id: string
  title: string
  action: string | null
  kind: 'decision' | 'blocked' | 'merge'
  readiness: QueueReadiness
  reasons: string[]
  cardIds: string[]
  executionIds: string[]
  homeIds: string[]
  decisionKeys: string[]
  evidence: Array<{ url: string; kind: 'card' | 'pull-request' | 'reference' }>
  sources: QueueSource[]
  checkpoint: string | null
  // Read/navigation never answers a decision. No domain action is exposed here.
  oneTouch: boolean
}

type Card = NonNullable<SourceSnapshot['intentions']['data']>['cards'][number]
const prop = (card: Card, name: string) => card.properties[name]?.value
const word = (card: Card, name: string) => text(prop(card, name))?.trim() || null
export function ownerActionTags(card: Card) {
  const values = prop(card, 'Will action')
  return (Array.isArray(values) ? values : [values]).filter((tag): tag is string =>
    typeof tag === 'string' && !!tag.trim() && !/^(none|no|false|n\/a|answered|resolved)$/i.test(tag.trim()))
}
const date = (card: Card, name: string) => text(record(prop(card, name)).start)
const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()
const complete = (value: unknown) => ['done', 'archived', 'completed', 'answered', 'resolved', 'merged'].includes(normalize(String(value)))
const future = (value: string | null, now: number) => !!value && Date.parse(value) > now
const fresh = (observation: Pick<Observation<unknown>, 'status' | 'data'>) => (observation.status === 'fresh' || observation.status === 'partial') && !!observation.data
const source = (kind: QueueSource['kind'], id: string, field: string, observation: Observation<unknown>): QueueSource => ({
  kind, id, field, observedAt: observation.observedAt, expiresAt: observation.expiresAt, status: observation.status, coverage: observation.coverage,
})
const rank: Record<QueueReadiness, number> = { 'ready-now': 0, 'needs-readiness-verification': 1, 'future-or-conditional': 2 }
const noRequest = /^\s*parked\b|\bno (?:active |current )?(?:decision|approval|request|action)|\bno .* requested\b/i
const unique = <T>(items: T[]) => [...new Set(items)]
const safeUrl = (value: string | null) => {
  try { const url = new URL(value!); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null } catch { return null }
}
const pulls = (item: QueueItem) => item.evidence.filter(e => e.kind === 'pull-request').map(e => e.url)
function link(item: QueueItem, value: string | null, kind: 'card' | 'reference' = 'reference') {
  const url = safeUrl(value)
  const pull = url ? releasePull(url) : null
  const canonical = pull ? `https://github.com/${pull.repository}/pull/${pull.number}` : url
  if (canonical && !item.evidence.some(e => e.url === canonical)) item.evidence.push({ url: canonical, kind: pull ? 'pull-request' : kind })
}
function lower(item: QueueItem, readiness: QueueReadiness, reason: string) {
  if (rank[readiness] > rank[item.readiness]) item.readiness = readiness
  item.reasons.push(reason)
}
type ActionContext = 'action' | 'owner-question' | 'execution-plan'
function restrictAction(item: QueueItem, value: string | null, context: ActionContext = 'action'): boolean {
  if (value) {
    const decoded = requestText(value)
    if (decoded === null || !displayRequestText(decoded, '')) {
      lower(item, 'needs-readiness-verification', 'Request text could not be decoded; verify the originating request')
      return true
    }
    value = decoded
    if (isCoordinationRequest(value)) {
      lower(item, 'needs-readiness-verification', 'Operational coordination contains separate requests, not one resolvable decision')
      return true
    }
  }
  // A corroborated question can describe conditional execution after the answer.
  // Check the question itself; structured dates/dependencies are checked separately.
  if (context === 'owner-question' && value?.includes('?')) value = value.slice(0, value.indexOf('?') + 1)
  const action = value?.replace(/^(?:decide|choose|determine)\s+(?:if|when)\b/i, '')
  let restricted = false
  if (context !== 'execution-plan' && action && /\b(?:when|after|once|until|pending|awaiting|if|later|tomorrow|not yet|blocked by|release-blocked)\b/i.test(action)) {
    restricted = true
    lower(item, 'future-or-conditional', 'Next action contains a future condition/prerequisite; it is retained in work context')
  }
  if (context !== 'execution-plan' && value && /\bthen\b|;\s*(?:then\s+)?(?:review|verify|test|build|run|deploy|release|merge|approve)\b|\band\s+(?:review|verify|test|build|run|deploy|release|merge|approve)\b/i.test(value)) {
    restricted = true
    lower(item, 'needs-readiness-verification', 'Next action still contains multiple steps; verify the one-touch owner decision')
  }
  return restricted
}
function context(item: QueueItem, card: Card, observation: Pick<Observation<unknown>, 'status' | 'data'>, now: number, ownerDecision = false, immediateRequest = false) {
  for (const name of ['Next action', 'Next Action']) restrictAction(item, word(card, name))
  item.cardIds.push(card.id)
  link(item, card.url ?? `https://www.notion.so/${card.id}`, 'card')
  link(item, word(card, 'Link')); link(item, word(card, 'Evidence'))
  item.checkpoint = date(card, 'Next check-in')
  const status = normalize(word(card, 'Status') ?? '')
  if (future(date(card, 'Start Date'), now) || (!ownerDecision && !immediateRequest && ['backlog', 'todo', 'queued', 'planned', 'spare tokens'].includes(status))) {
    lower(item, 'future-or-conditional', 'Planned work or an agreed future start; no immediate owner decision')
  }
  const wait = word(card, 'Waiting For')
  if (wait && !ownerDecision && !(immediateRequest && /\bWill\b/.test(wait))) lower(item, 'future-or-conditional', `Published dependency/wait: ${wait}`)
  else if (!wait && status === 'waiting for' && !ownerDecision) lower(item, 'future-or-conditional', 'Waiting For status without a named next action; verify the prerequisite')
  if (wait && (ownerDecision || immediateRequest || strictlyNeedsWill(card))) {
    for (const line of wait.split('\n').filter(line => line.trim())) {
      const typed = parseWaitLine(line)
      if (!typed && !strictlyNeedsWill(card) && !line.startsWith('Will:')) continue
      if (typed ? typed.type !== 'Actor' || typed.id !== 'Will' : !line.startsWith('Will:')) lower(item, 'future-or-conditional', `Published dependency/wait: ${line}`)
      else restrictAction(item, typed?.dependency ?? line)
    }
  }
  if (word(card, 'Waiting For ID') && !strictlyNeedsWill(card)) lower(item, 'future-or-conditional', 'Published structured dependency must clear before the decision is immediate')
  if (!fresh(observation)) lower(item, 'needs-readiness-verification', 'Notion observation is stale or unavailable; last-known action only')
  if (card.properties['Will action']?.hasMore || !word(card, 'Owner') || !word(card, 'Status')) {
    lower(item, 'needs-readiness-verification', 'Owner, status or action context is incomplete')
  }
}

/** Candidate selection cannot require Desk preparation/history: the exact
 * card's property ask may be claimable while that history is still loading. */
type ClaimItem = QueueItem & Partial<Pick<NeedsWillItem, 'requests' | 'proposalHistoryComplete' | 'pulls'>>
export function claimRequestCandidate(item: ClaimItem) {
  return item.kind === 'decision' || item.kind === 'merge'
}
function verifiedClaimRequest(item: ClaimItem) {
  if (item.proposalHistoryComplete === false || item.decisionResolution && item.decisionResolution.state !== 'resolved') return false
  if (item.kind === 'merge') return item.readiness === 'ready-now'
  // Decisions can be immediate while the work itself is planned. Recompute
  // their card-local readiness from fresh facts rather than display prose.
  // An unverified associated PR cannot establish an actionable approval.
  return item.kind === 'decision' && !item.pulls?.some(pull => !pull.readiness)
}
export function claimCardReadiness(item: ClaimItem, card: Card, now = Date.now()) {
  if (!strictlyNeedsWill(card)) return null
  const current = word(card, 'Next action') ?? word(card, 'Next Action')
  const actions = prop(card, 'Will action')
  const tags = (Array.isArray(actions) ? actions : [actions]).filter((action): action is string => typeof action === 'string').map(normalize)
  if (deferredDecisionCard(card) || complete(word(card, 'Status')) || future(date(card, 'Start Date'), now)) return null
  // Retain known answers even when the rest of the history is incomplete.
  // A property ask must not resurrect an already answered structured request;
  // an answer bound to another source does not close an independent request.
  if (item.requests?.some(request => request.cardId === card.id && request.answered &&
    request.requestedFrom?.trim().toLowerCase() === 'will' && tags.includes(normalize(request.action)) &&
    (!request.sourceRequest || !item.sources.some(source => source.request?.home != null) &&
      !item.requests?.some(open => open.cardId === card.id && !open.answered &&
        open.requestedFrom?.trim().toLowerCase() === 'will' && tags.includes(normalize(open.action))) ||
      item.sources.some(source => source.request && source.request.home !== null &&
        requestAnchor(source.request) === requestAnchor(request.sourceRequest!))))) return null
  const propertyAsk = normalize(word(card, 'Owner') ?? '') === 'will' &&
    normalize(word(card, 'Status') ?? '') === 'waiting for' &&
    !card.properties['Will action']?.hasMore && tags.some(tag => ['decision', 'do', 'merge', 'elevated command'].includes(tag)) &&
    /^Will:\s*\S/.test(word(card, 'Waiting For') ?? '') &&
    word(card, 'Waiting For Type') === 'Actor' && word(card, 'Waiting For ID') === 'Will'
  if (propertyAsk) return { readiness: 'ready-now' as const, reasons: [
    ...item.reasons, 'Current Will property ask is actionable for claims; Desk preparation history is not required',
  ] }
  const decisionRequest = tags.length > 0 && tags.every(tag => ['decision', 'approval', 'approve'].includes(tag))
  const requests = item.proposalHistoryComplete === true ? item.requests?.filter(request => request.cardId === card.id && !request.answered &&
    request.requestedFrom?.trim().toLowerCase() === 'will' && tags.includes(normalize(request.action))) ?? [] : []
  const request = requests[0]
  const wait = word(card, 'Waiting For')
  const concrete = current ?? request?.question
  const ownerWait = !!wait && /\bWill\b/.test(wait)
  const ownerRequest = !!concrete && (normalize(word(card, 'Owner') ?? '') === 'will' || decisionRequest || !!request || ownerWait)
  if (!verifiedClaimRequest(item) || item.readiness !== 'ready-now' && !ownerRequest) return null
  // Approval tags can describe an immediate decision. Commands and releases
  // must retain their existing prerequisite/authority verification.
  if (item.readiness !== 'ready-now' && tags.some(tag => !['decision', 'approval', 'approve'].includes(tag))) return null
  if (item.sources.some(source => !['fresh', 'partial'].includes(source.status) || source.coverage === 'unknown' ||
    !!source.expiresAt && !(Date.parse(source.expiresAt) > now) ||
    source.kind === 'firstmate' && source.readiness !== 'ready-now' ||
    source.request?.home === null && source.id !== card.id && source.readiness !== 'ready-now')) return null
  // A tag/owner without an action must not survive a stale queue snapshot.
  const keyedRequest = item.sources.some(source => source.kind === 'firstmate' && source.responseAnchor && source.readiness === 'ready-now' && source.action)
  const routed = ownerRequest || keyedRequest || !!current &&
    (Array.isArray(actions) ? actions : [actions]).some(action => typeof action === 'string' && /^(decision|approval|approve|merge)$/i.test(action.trim()))
  if (!routed) return null
  const action = concrete ?? (keyedRequest ? item.action : null)
  if (!action || noRequest.test(action) || !!wait && noRequest.test(wait)) return null
  const checked = { ...item, action, readiness: 'ready-now' as QueueReadiness, reasons: [] as string[], cardIds: [] as string[], evidence: [...item.evidence] }
  for (const request of requests) {
    if (!request.question || noRequest.test(request.question) || request.since && !(Date.parse(request.since) <= now)) return null
    restrictAction(checked, request.question)
  }
  context(checked, card, { status: 'fresh', data: card }, now, keyedRequest, ownerRequest)
  restrictAction(checked, action, keyedRequest ? 'owner-question' : 'action')
  if (checked.readiness !== 'ready-now') return null
  return { readiness: checked.readiness, reasons: [...new Set([...(item.readiness === 'ready-now' ? item.reasons : []), ...checked.reasons,
    'Fresh exact-card evidence confirms a concrete owner-only action now'])] }
}

/** Read-only, deterministic projection; a checkpoint is ordering context, never readiness proof. */
export function buildQueue(input: SourceSnapshot, pullStates: ReadonlyMap<string, PullReadiness> = new Map(), now = Date.now(), inventory: PullsRead | null = null) {
  const intentions = ageObservation(input.intentions, now)
  const fleet = input.fleet.map(home => ({ ...home, observation: ageObservation(home.observation, now) }))
  const scene = reconcileScene({ ...input, intentions, fleet }, now)
  const cards = new Map((intentions.data?.cards ?? []).map(card => [card.id, card]))
  const candidates: QueueItem[] = []
  const actionContexts = new Map<QueueItem, ActionContext>()
  const accountable = (card: Card, home: string) => {
    const owner = normalize(word(card, 'Owner') ?? '')
    const label = fleet.find(row => row.source.home === home)?.source.label
    return ['firstmate', 'will'].includes(owner) || !!label?.trim() && owner === normalize(label)
  }
  const resolvedMerges = new Set<QueueItem>()
  const tagOnlyCandidates = new Set<QueueItem>()
  const identities = new Map<QueueItem, string[]>()
  const explicitPulls = new Map<QueueItem, string[]>()
  const pullIds = (values: Array<string | null>) => unique(values.flatMap(value => {
    const pull = value && releasePull(value)
    return pull ? [`pr:https://github.com/${pull.repository}/pull/${pull.number}`] : []
  }))
  const blank = (id: string, title: string, action: string | null, kind: QueueItem['kind']): QueueItem => ({
    id, title, action, kind, readiness: 'ready-now', reasons: [], cardIds: [], executionIds: [], homeIds: [], decisionKeys: [], evidence: [], sources: [], checkpoint: null, oneTouch: false,
  })

  const homeRequests = fleet.map((home, homeIndex) => {
    const observation = home.observation
    const tasks = observation.data?.tasks ?? []
    const backlog = observation.data?.backlog ?? []
    const workers = tasks.map(task => ({ key: JSON.stringify(task.identity), id: String(task.id), objective: String(task.backlog.title ?? task.id),
      state: String(task.current_state.state), detail: String(task.current_state.detail ?? ''), prUrl: null }))
    const requests = sourceRequests(home.source.home, homeIndex,
      tasks.map(task => ({ ...task, completed: task.queue?.completed,
        hints: { open_decisions: task.queue?.decisions ?? [] } })),
      backlog.map(row => ({ ...row, hold_kind: row.queue?.holdKind, merged: row.queue?.completed,
        body_lines: row.queue?.originTaskId ? [`Origin: ${row.queue.originTaskId}`] : [] })), workers, fresh(observation))
    for (const task of tasks) {
      if (!['needs-decision', 'held'].includes(String(task.current_state.state)) || task.queue?.decisions.length || task.queue?.completed || requests.some(entry => entry.request.taskId === task.id)) continue
      requests.push({ request: { home: home.source.home, taskId: text(task.id), id: null, kind: 'decision' }, ownerReady: false, matchedHoldId: null,
        card: { key: JSON.stringify([home.source.home, task.id, 'unkeyed']), homeIndex, taskId: text(task.id),
          decisionKey: null, holdId: null, dismissal: null, type: 'decision', headline: text(task.current_state.detail) ?? 'Read the source request',
          detail: '', workerKey: null, workerId: text(task.id), ageDays: null, prUrl: null, repository: null, prNumber: null, reviewStatus: null, ci: 'unknown' } })
    }
    return requests
  })
  // A Decision action names the owner. Corroborate it with one open keyed
  // request on its canonical card, never with matching titles or a bare key.
  const ownerDecisions = new Map<string, { request: FirstMateRequest; taskHoldId: string | null; queueId: string }>()
  const keyedByCard = new Map<string, Array<{ request: FirstMateRequest; taskHoldId: string | null; queueId: string }>>()
  fleet.forEach((home, index) => {
    for (const entry of homeRequests[index]!) {
      const request = entry.request
      if (request.kind !== 'decision' || !request.id || !request.taskId || entry.card.type === 'blocked') continue
      const task = home.observation.data?.tasks.find(task => task.id === request.taskId)
      const hold = home.observation.data?.backlog?.find(row => row.id === entry.matchedHoldId)
      const canonical = decisionCard(request, [...(task?.cardReferences ?? []), ...(hold?.cardReferences ?? [])], intentions, now)
      if (!canonical.cardId) continue
      const taskHolds = homeRequests[index]!.filter(candidate => candidate.ownerReady && candidate.request.kind === 'hold' &&
        candidate.request.taskId === request.taskId)
      // Origin is an explicit task binding. Competing holds cannot choose a
      // proposal/request identity on the owner's behalf.
      const taskHold = taskHolds.length === 1 ? taskHolds[0] : undefined
      // Keep the previously answerable request key so saved typed proposals
      // remain bound after the card and its task question join this item.
      const holdId = entry.matchedHoldId ?? taskHold?.matchedHoldId
      const queueId = holdId ? JSON.stringify(['hold', request.home, holdId]) : requestAnchor(request)
      const binding = { request, taskHoldId: holdId ?? null, queueId }
      keyedByCard.set(canonical.cardId, [...(keyedByCard.get(canonical.cardId) ?? []), binding])
    }
  })
  for (const [id, bindings] of keyedByCard) {
    const card = cards.get(id)
    const actions = card && prop(card, 'Will action')
    const tags = (Array.isArray(actions) ? actions : [actions]).filter(value => typeof value === 'string' && value.trim())
    if (card && !card.archived && !card.in_trash && !complete(word(card, 'Status')) &&
      accountable(card, bindings[0]!.request.home) &&
      !card.properties['Will action']?.hasMore && tags.length === 1 && normalize(String(tags[0])) === 'decision' &&
      new Set(bindings.map(binding => requestAnchor(binding.request))).size === 1) ownerDecisions.set(id, bindings[0]!)
  }

  for (const card of cards.values()) {
    if (fresh(intentions) && (card.archived || card.in_trash || complete(word(card, 'Status')))) continue
    let tags = ownerActionTags(card)
    const owner = normalize(word(card, 'Owner') ?? '')
    // A mention in a title is not an owner request. Tags only create candidates.
    const waitingForWill = /\bWill\b/.test(word(card, 'Waiting For') ?? '')
    const linkedPulls = queuePulls({ cardIds: [card.id], evidence: [word(card, 'Link'), word(card, 'Evidence')].flatMap(url => url ? [{ kind: 'pull-request', url }] : []) }, inventory)
    const pr = linkedPulls.length === 1 ? pullStates.get(linkedPulls[0]!.url) : undefined
    const resolvedMerge = tags.some(tag => normalize(tag) === 'merge') && linkedPulls.length === 1 &&
      (inventoryPullState(linkedPulls[0]!.url, inventory) === 'not-open' || pr?.status === 'fresh' &&
      (!pr.expiresAt || Date.parse(pr.expiresAt) > now) && (pr.state === 'merged' || pr.state === 'closed'))
    if (resolvedMerge) {
      tags = tags.filter(tag => normalize(tag) !== 'merge')
      if (!tags.length && !waitingForWill) continue
    }
    if ((owner !== 'will' || isReviewStatus(word(card, 'Status'))) && !tags.length && !waitingForWill) continue
    const action = word(card, 'Next action') ?? word(card, 'Next Action')
    const merge = tags.some(tag => normalize(tag) === 'merge')
    const remainingAction = resolvedMerge && (!action || /^(?:please\s+)?merge\b/i.test(action))
      ? [tags.join(', '), waitingForWill ? word(card, 'Waiting For') : null].filter(Boolean).join('; ') : action
    const item = blank(JSON.stringify(['card', card.id]), word(card, 'Name') ?? card.id, remainingAction, merge ? 'merge' : 'decision')
    if (resolvedMerge) resolvedMerges.add(item)
    context(item, card, intentions, now, ownerDecisions.has(card.id), strictlyNeedsWill(card))
    if (resolvedMerge && remainingAction !== action) lower(item, 'needs-readiness-verification', 'Merge request resolved; verify the concrete next action for the remaining asks')
    item.sources.push({ ...source(card.id.startsWith('jira:') ? 'jira' : 'notion', card.id, 'Owner/Status/Will action/Waiting For/Next action/Start Date/Next check-in/Link/Evidence', intentions),
      actions: tags, request: { home: null, taskId: null, id: card.id, kind: card.id.startsWith('jira:') ? 'jira-card' : 'notion-card' } })
    identities.set(item, [item.id, ...(ownerDecisions.has(card.id) ? [ownerDecisions.get(card.id)!.queueId] : [])])
    explicitPulls.set(item, pullIds([word(card, 'Link'), word(card, 'Evidence')]))
    if (ownerDecisions.has(card.id)) tagOnlyCandidates.add(item)
    if (!ownerDecisions.has(card.id) && (owner !== 'will' || !action)) {
      if (item.readiness === 'ready-now') tagOnlyCandidates.add(item)
      lower(item, 'needs-readiness-verification', ownerActionNeedsVerification)
    }
    if (!merge && !strictlyNeedsWill(card) && tags.some(tag => !['decision'].includes(normalize(tag)))) {
      tagOnlyCandidates.delete(item)
      lower(item, 'needs-readiness-verification', 'Command/release readiness requires prerequisite and authority verification')
    }
    if (item.readiness === 'ready-now') item.reasons.push(ownerDecisions.has(card.id) ? 'Explicit owner Decision action corroborated by an open keyed First Mate request' : 'Published owner Will and a concrete next action, with no published dependency')
    candidates.push(item)
  }

  fleet.forEach((home, homeIndex) => {
    const observation = home.observation
    const tasks = observation.data?.tasks ?? []
    const backlog = observation.data?.backlog ?? []
    const requests = homeRequests[homeIndex]!
    for (const entry of requests) {
      const { card: call, request } = entry
      const task = tasks.find(task => task.id === request.taskId)
      const requestId = request.id
      const hold = backlog.find(row => row.id === entry.matchedHoldId)
      const execution = scene.executions.find(e => e.home === home.source.home && e.identity.task_id === call.taskId)
      const refs = [...(task?.cardReferences ?? []), ...(hold?.cardReferences ?? [])]
      const exactBinding = request.kind === 'hold' ? [...ownerDecisions].find(([, binding]) =>
        binding.request.home === request.home && binding.taskHoldId === request.id &&
        (request.taskId === null || request.taskId === binding.request.taskId)) : undefined
      const canonical = exactBinding ? { cardId: exactBinding[0] } : decisionCard(request, refs, intentions, now)
      const known = canonical.cardId ? [cards.get(canonical.cardId)].filter((card): card is Card => !!card) : []
      const canonicalRelationship = known.length === 1
      const binding = canonical.cardId ? ownerDecisions.get(canonical.cardId) : undefined
      const ownerDecision = !!binding && request.home === binding.request.home && (request.taskId === binding.request.taskId || !!exactBinding) &&
        (request.kind === 'decision' && request.id === binding.request.id || request.kind === 'hold' &&
          (request.id === binding.taskHoldId || request.id === binding.request.taskId))
      const ownerReady = entry.ownerReady || ownerDecision
      // A Notion status change is not an acknowledgment of a First Mate request.
      const item = blank(call.key, call.headline,
        call.headline.trim() || null, call.type === 'blocked' ? 'blocked' : 'decision')
      const actionContext = ownerDecision ? request.kind === 'hold' ? 'execution-plan' : 'owner-question' : 'action'
      actionContexts.set(item, actionContext)
      restrictAction(item, call.headline, actionContext)
      restrictAction(item, text(hold?.hold_reason), actionContext)
      restrictAction(item, text(task?.backlog.hold_reason), actionContext)
      item.homeIds.push(home.source.home)
      if (execution) item.executionIds.push(execution.id)
      if (requestId && call.type !== 'blocked') item.decisionKeys.push(requestId)
      item.sources.push({ question: call.headline, generation: task?.identity.spawn_gen ?? null, ...source('firstmate', call.key, request.kind === 'decision' ? 'hints.open_decisions' : 'backlog.hold', observation), request,
        ...(entry.ownerReady && request.id ? { responseAnchor: requestAnchor(request) } : {}) })
      // Readiness also depends on the Notion feed staying fresh enough to
      // verify that this request has not already been answered in its context.
      item.sources.push(source('notion', intentions.data?.dataSourceId ?? 'configured-source', 'request-readiness-context', intentions))
      // Request ids are scoped. A shared bare key on two workers is never identity.
      identities.set(item, [call.key, ...(ownerDecision ? [binding!.queueId] : []), ...(entry.matchedHoldId ? [JSON.stringify(['hold', request.home, entry.matchedHoldId])] : [])])
      link(item, text(task?.pr.url)); link(item, text(hold?.pr_url))
      // PR membership stays evidence. Only a URL in the question or the
      // request's own hold field can supply PR identity.
      const questionLinks = (call.headline.match(/https:\/\/[^\s<>"']+/g) ?? []).map(url => url.replace(/[),.;!?]+$/, '')).filter(url => parsePullUrl(url))
      for (const url of questionLinks) link(item, url)
      explicitPulls.set(item, pullIds([text(hold?.pr_url), ...questionLinks]))
      if (canonicalRelationship) for (const card of known) context(item, card, intentions, now, ownerDecision, strictlyNeedsWill(card))
      if (canonicalRelationship && known.some(card => !accountable(card, request.home))) {
        lower(item, 'needs-readiness-verification', 'Card owner is outside the reconciled First Mate/Will request; verify accountability')
      }
      if (!canonicalRelationship) {
        lower(item, 'needs-readiness-verification', canonical.reason ?? 'Canonical card is outside the readable source; verify context')
      }
      if (!fresh(observation) || !fresh(intentions)) lower(item, 'needs-readiness-verification', 'Fleet/Notion context is stale or unavailable; absence of an answered action cannot be verified')
      if (call.type === 'blocked' || !item.action || !ownerReady) {
        lower(item, 'needs-readiness-verification', 'No owner-actionable record explicitly matches this request ID')
      }
      if (future(text(hold?.hold_until), now) || future(text(task?.backlog.hold_until), now) || text(hold?.blocked_by) || text(task?.backlog.blocked_by)) {
        lower(item, 'future-or-conditional', 'Published hold/dependency must clear before the decision is immediate')
      }
      for (const timing of [hold?.hold_until, task?.backlog.hold_until]) {
        if (timing && !Number.isFinite(Date.parse(String(timing)))) lower(item, 'needs-readiness-verification', 'Hold timing is not a verifiable date')
      }
      if (item.readiness === 'ready-now') item.reasons.push(ownerDecision ? 'Explicit owner Decision action corroborated by an open keyed First Mate request' : 'First Mate publishes an owner-routed keyed decision or an explicitly captain-actionable hold')
      candidates.push(item)
    }
  })

  const verifyPull = (item: QueueItem) => {
    const urls = pulls(item)
    if (item.kind === 'merge') {
      if (urls.length !== 1) {
        if (inventory) item.action = 'PR state unverified'
        lower(item, 'needs-readiness-verification', 'PR state unverified')
        lower(item, 'needs-readiness-verification', 'A merge request needs exactly one recognized PR evidence link')
      }
      else {
        const inventoryState = inventoryPullState(urls[0]!, inventory)
        if (inventoryState === 'not-open') return false
        if (inventory && inventoryState === 'unverified') {
          item.action = 'PR state unverified'
          lower(item, 'needs-readiness-verification', 'PR state unverified')
        }
        const observed = pullStates.get(urls[0]!)
        const pr = observed?.expiresAt && Date.parse(observed.expiresAt) <= now ? { ...observed, status: 'stale' as const } : observed
        if (pr && !item.sources.some(source => source.kind === 'github' && source.id === urls[0])) item.sources.push({ kind: 'github', id: urls[0]!, field: 'pull/head/checks/mergeability', observedAt: pr.observedAt,
          expiresAt: pr.expiresAt, status: pr.status, coverage: pr.status === 'fresh' ? 'complete' : 'unknown' })
        if (pr?.status === 'fresh' && (pr.state === 'merged' || pr.state === 'closed')) return false
        if (pr?.status !== 'fresh') lower(item, 'needs-readiness-verification', 'PR state unverified')
        else if (pr.draft || pr.checks === 'pending' || pr.checks === 'failed' || pr.mergeability === 'blocked') lower(item, 'future-or-conditional', 'PR is draft, blocked, or still requires passing checks')
        else if (pr.state !== 'open' || pr.checks !== 'passed' || pr.mergeability !== 'ready') lower(item, 'needs-readiness-verification', 'Current PR head/checks/mergeability do not yet prove merge readiness')
        else if (scene.executions.some(execution => item.executionIds.includes(execution.id) &&
          /^[a-f0-9]{40,64}$/.test(String(execution.source.pr.head)) && execution.source.pr.head !== pr.head)) {
          lower(item, 'needs-readiness-verification', 'Published execution PR head conflicts with the checked PR head')
        }
        else item.reasons.push('Current PR is open, ready for merge, with passing checks on its observed head; this does not prove delivery')
      }
    }
    return true
  }
  // Snapshot source-local readiness BEFORE combining identities. A ready card
  // cannot promote an unverified worker question into an actionable response.
  const retained: QueueItem[] = []
  for (const item of candidates) {
    for (const pull of queuePulls(item, inventory)) link(item, pull.url)
    if (restrictAction(item, item.action, actionContexts.get(item))) tagOnlyCandidates.delete(item)
    const merge = !resolvedMerges.has(item) && item.kind !== 'blocked' && (item.kind === 'merge' || (!!item.action && /^(?:please\s+)?merge\b/i.test(item.action)))
    if (merge) item.kind = 'merge'
    if (!verifyPull(item)) continue
    for (const source of item.sources) if (source.request) Object.assign(source, { readiness: item.readiness, action: item.action, reasons: [...item.reasons] })
    retained.push(item)
    // An explicitly published PR URL is identity. Contextual card membership is not.
    identities.get(item)!.push(...(explicitPulls.get(item) ?? []))
  }
  // Connected components also cover a bridge source sharing a request id with
  // one item and a PR URL with another. Arrival order never loses a source.
  const groups: Array<{ items: QueueItem[]; ids: Set<string> }> = []
  for (const item of retained) {
    const ids = identities.get(item)!
    const matches = groups.filter(group => ids.some(id => group.ids.has(id)))
    const group = { items: [item, ...matches.flatMap(group => group.items)], ids: new Set([...ids, ...matches.flatMap(group => [...group.ids])]) }
    for (const match of matches) groups.splice(groups.indexOf(match), 1)
    groups.push(group)
  }
  const result = groups.map(group => {
    const members = group.items.sort((a, b) => a.id.localeCompare(b.id))
    const item = members[0]!
    const substantive = members.filter(member => !tagOnlyCandidates.has(member))
    const readiness = (substantive.length ? substantive : members).reduce<QueueReadiness>((value, member) => rank[member.readiness] > rank[value] ? member.readiness : value, 'ready-now')
    const preferred = members.find(member => member.readiness === readiness && member.action) ?? members.find(member => member.action)
    item.identities = [...group.ids].sort()
    item.id = item.identities.find(id => id.startsWith('pr:')) ?? [...ownerDecisions.values()].find(binding => group.ids.has(binding.queueId))?.queueId ?? item.identities[0]!
    item.readiness = readiness
    item.action = preferred?.action ?? null
    item.kind = members.some(member => member.kind === 'merge') ? 'merge' : item.kind
    item.sources = [...new Map(members.flatMap(member => member.sources).map(source => [JSON.stringify([source.kind, source.id, source.field]), source])).values()]
    item.reasons = members.flatMap(member => member.reasons)
    item.cardIds = unique(members.flatMap(member => member.cardIds))
    item.executionIds = unique(members.flatMap(member => member.executionIds))
    item.homeIds = unique(members.flatMap(member => member.homeIds))
    item.decisionKeys = unique(members.flatMap(member => member.decisionKeys))
    item.evidence = [...new Map(members.flatMap(member => member.evidence).map(evidence => [evidence.url, evidence])).values()]
    return item
  })
  const items = result.filter(item => {
    if (!verifyPull(item)) return false
    item.oneTouch = item.readiness === 'ready-now' && !!item.action
    item.reasons = unique(item.reasons)
    return true
  }).sort((a, b) => rank[a.readiness] - rank[b.readiness] ||
    (Date.parse(a.checkpoint ?? '') || Infinity) - (Date.parse(b.checkpoint ?? '') || Infinity) || a.id.localeCompare(b.id))
  const meta = <T>(observation: Observation<T>) => { const { data: _data, ...rest } = observation; return rest }
  return { generatedAt: new Date(now).toISOString(), scope: input.scope, readOnly: true as boolean,
    coverage: { intentions: meta(intentions), fleet: fleet.map(home => ({ home: home.source.home, ...meta(home.observation) })),
      wholeFarm: 'not-certified' as const, cardBodies: 'not-collected' as const, emptyQueueMeansAllClear: false as const },
    warnings: [...input.warnings, 'Card-body-only next actions/evidence are not collected; verify candidates against the card. A checkpoint is not readiness proof.'],
    needsWill: undefined as NeedsWillItem[] | undefined, operationalExceptions: undefined as ExecutionWarning[] | undefined,
    // Only the small property projection needed before a claim's exact read.
    claimCards: [...cards.values()].filter(strictlyNeedsWill).map(card => ({ ...card, properties: Object.fromEntries(
      ['Owner', 'Status', 'Will action', 'Waiting For', 'Waiting For Type', 'Waiting For ID', 'Initiative', 'Area'].flatMap(name => card.properties[name] ? [[name, card.properties[name]!]] : [])) })),
    pullCoverage: undefined as Pick<import('../../shared/pulls').PullsRead, 'repositories' | 'warnings' | 'associationsComplete'> | undefined,
    reviews: reviewView(intentions, undefined, now),
    reviewRecoveries: [] as Array<{ cardId: string; result: import('../../shared/workflow').StartWorkResult }>,
    reviewExceptions: [] as import('./reviewDeployment').HandoffException[],
    items, counts: Object.fromEntries(Object.keys(rank).map(readiness => [readiness, items.filter(item => item.readiness === readiness).length])),
  }
}

export function queueRequestKey(card: import('./workReader').WorkCard, fleet: SourceSnapshot['fleet'], request: FirstMateRequest) {
  const observedAt = new Date().toISOString()
  const queue = buildQueue({ generatedAt: observedAt, scope: 'configured-homes-only', warnings: [], fleet,
    intentions: { status: 'fresh', coverage: 'complete', observedAt, attemptedAt: observedAt, expiresAt: null, error: null,
      data: { dataSourceId: 'bound-request', schema: {}, cards: [card], hasMore: false, truncatedRelations: [], missingSchemaProperties: [], scope: 'bound-request' } } })
  return queue.items.find(item => item.sources.some(source => source.request && source.request.home !== null && requestAnchor(source.request) === requestAnchor(request)))?.id
}
