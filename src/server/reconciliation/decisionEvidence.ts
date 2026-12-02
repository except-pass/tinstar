import { createHash } from 'node:crypto'
import type { WorkCard } from './workReader'
import { hasUnverifiedRetractions, requestHistory, type CardContextRead } from './cardContext'
import { checkInReport } from './checkInWatchdog'
import { jiraWorkIdentity } from '../../shared/workIdentity'
import { decisionRequests, isDecisionRetraction, workflowReceipt } from '../../shared/workflowRequests'
import { actionableWillCard, deferredDecisionCard, isCurrentWillRequest } from './claimPolicy'

export const deskAnswerMarker = 'Tin Star Desk answer: '
const value = (card: WorkCard, name: string) => card.properties[name]?.value
const canonical = (value: unknown) => JSON.stringify(value, (_key, entry: unknown) =>
  entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))) : entry)

const decisionFields = ['Name', 'Owner', 'Status', 'Will action', 'Waiting For', 'Waiting For Type', 'Waiting For ID',
  'Next action', 'Next Action', 'Link', 'Evidence', 'GitHub', 'GitHub PRs', 'Pull requests',
  'Initiative', 'Epic', 'Area', 'Sub-area', 'Parent item', 'Requires production verification']

function decisionProperties(card: WorkCard) {
  return Object.fromEntries(decisionFields.map(name => {
    const raw = value(card, name)
    return [name, Array.isArray(raw) ? [...raw].sort() : raw ?? null]
  }))
}

export const decisionPropertyRevision = (card: WorkCard) => createHash('sha256').update(canonical(decisionProperties(card))).digest('hex')

function decisionCardRevision(card: WorkCard, blocks: CardContextRead['blocks']) {
  const prose = (text: string) => text.replace(/\r\n?/g, '\n').trim()
  const body = blocks.filter(block => block.type !== 'comment').map(block => [block.type, prose(block.text)])
  const comments = blocks.filter(block => block.type === 'comment' && (isDecisionRetraction(block.text) && workflowReceipt(block) ||
    !checkInReport(block.text) &&
    !block.text.split('\n').at(-1)?.startsWith(deskAnswerMarker) &&
    !block.text.includes('Tin Star prepared packet:') && !block.text.includes('Tin Star operation: ["waiting-on-main",')))
    .map(block => prose(block.text)).filter(Boolean).sort()
  return createHash('sha256').update(canonical([decisionProperties(card), body, comments])).digest('hex')
}

export const actionableDecisionCard = (card: WorkCard) => !card.source?.synthetic && !jiraWorkIdentity(card.id) && actionableWillCard(card)

const prepStatusExcluded = (status: unknown) => ['waiting for prod release', 'delegated to person'].includes(String(status ?? '').trim().toLowerCase())

/** `[TEST ...]` titles are scripted fixtures, not owner decisions, so preparation must not send them. */
const isTestDecisionCard = (card: WorkCard) => /^\[TEST(?:\]| )/.test(String(value(card, 'Name') ?? ''))

export function prepBlocked(card: WorkCard) {
  return !!card.source?.synthetic || isTestDecisionCard(card) || !!jiraWorkIdentity(card.id) ||
    deferredDecisionCard(card) || prepStatusExcluded(value(card, 'Status'))
}

function openPrepRequests(card: WorkCard, blocks: CardContextRead['blocks']) {
  if (prepBlocked(card) || hasUnverifiedRetractions({ outcome: 'available', blocks })) return []
  const history = requestHistory(blocks.filter(block => block.type !== 'code'))
  const chronology = new Map(history.map((note, position) => [note.id, {
    position, type: note.type, created: Date.parse(note.createdAt ?? note.created_time ?? ''),
  }]))
  const answers = history.filter(note =>
    note.type === 'comment' && note.text.trimEnd().split('\n').at(-1)?.startsWith(deskAnswerMarker))
    .map(note => chronology.get(note.id)!)
  return decisionRequests(history, { multilineQuestion: true }).filter(request => {
    if (request.answered) return false
    const source = chronology.get(request.sourceId)!
    return answers.every(answer => Number.isFinite(source.created) && Number.isFinite(answer.created) && source.created !== answer.created
      ? source.created > answer.created
      : source.type === 'comment' && source.position > answer.position)
  })
}

export function decisionCardSource(card: WorkCard, blocks: CardContextRead['blocks']) {
  const title = String(value(card, 'Name') || 'Decision card')
  const requests = openPrepRequests(card, blocks)
  const request = requests.length === 1 ? requests[0] : undefined
  const question = request && isCurrentWillRequest(request, value(card, 'Will action')) ? request.question?.trim() ?? '' : ''
  return {
    card,
    title,
    question,
    propertyRevision: decisionPropertyRevision(card),
    revision: decisionCardRevision(card, blocks),
    actionable: actionableDecisionCard(card),
    prepEligible: !!question,
  }
}
export type DecisionCardSource = ReturnType<typeof decisionCardSource>
