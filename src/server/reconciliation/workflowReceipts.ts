import { readFile, rename, writeFile } from 'node:fs/promises'
import { acquireOrderedLock } from '../infra/lock'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ClawsonMergePlan } from '../../shared/clawsonMerge'

export interface HandoffReceiptState {
  pending?: string[]
  pending_update?: string
  contract_done?: boolean
  created?: boolean
  properties_done?: boolean
  assignment_done?: boolean
  notified?: boolean
  original?: Record<string, unknown>
}
export interface ReviewReceiptState {
  input?: unknown
  recovery_reason?: string
  original: Record<string, unknown>
  desired: Record<string, unknown>
  note: string
  actor: string
  note_pending?: boolean
  done?: boolean
}
type JiraWorkOutcome = {
  outcome: 'not-saved' | 'partially-saved'
  code: 'invalid-work' | 'jira-unavailable' | 'unconfirmed'
  operation_id: string
  card_id?: string
  message: string
} | { outcome: 'saved'; card_id: string; message?: string }
export interface DecisionToolReceiptState {
  signature: string
  owner: string | null
  when: string
  edit_dispatched?: boolean
  transition_dispatched?: boolean
  history?: { total: number; last: string | null }
  comment_posted?: boolean
  notified?: boolean
  notification?: { state: 'delivered' | 'queued' | 'unavailable'; home?: string | null; detail?: string; error?: string }
  audited?: boolean
  outcome?: {
    remaining_open_questions?: string[]
  }
}
export interface AttachmentReceiptState {
  signature: string
  dispatched?: boolean
  baseline_attachment_ids?: string[]
  attachment?: { id: string; filename: string; size: number }
  comment_dispatched?: boolean
  comment_baseline?: { ids: unknown[]; time: number }
  comment_posted?: boolean
  rejected?: { outcome: 'not-saved'; code: 'jira-unavailable'; operation_id: string; card_id: string; message: string }
  outcome?: { attachment: { id: string; filename: string; size: number } }
}
interface Receipt { input: string; cardId?: string; handoff?: HandoffReceiptState; review?: ReviewReceiptState; jiraWork?: { dispatched: boolean; waitChangeReason?: string; staged?: boolean; destination?: string; history?: { total: number; last: string | null }; outcome?: JiraWorkOutcome }; decisionTool?: DecisionToolReceiptState; jiraAttachment?: AttachmentReceiptState; clawsonMerge?: { plan: ClawsonMergePlan; stagedCardId?: string } }

/** Creation latches and handoff reconciliation state share this receipt store.
 * See docs/features/workflow.md for persistence and retry guarantees; this is
 * never an offline work queue or an authoritative card. */
export class CreationReceipts {
  constructor(private root?: string) {}
  private memory: Record<string, Receipt> = {}
  private async read() {
    if (!this.root) return this.memory
    try {
      const value: unknown = JSON.parse(await readFile(join(this.root, 'workflow-create-receipts.json'), 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid creation receipts')
      return value as typeof this.memory
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error }
  }
  async get(key: string) { return (await this.read())[key] }
  async entries(prefix: string) { return this.list(prefix) }
  async list(prefix: string) { return Object.entries(await this.read()).filter(([key]) => key.startsWith(prefix)) }
  private async change<T>(edit: (values: Record<string, Receipt>) => T, deadline?: number) {
    if (!this.root) return edit(this.memory)
    const unlock = await acquireOrderedLock(join(this.root, 'workflow-create-receipts.lock'), deadline)
    try {
      const values = await this.read(), updated = edit(values)
      const path = join(this.root, 'workflow-create-receipts.json'), temp = `${path}.${randomUUID()}.tmp`
      await writeFile(temp, JSON.stringify(values), { mode: 0o600 }); await rename(temp, path)
      return updated
    } finally { await unlock() }
  }
  put(key: string, input: string, cardId?: string, handoff?: HandoffReceiptState) {
    return this.change(values => { values[key] = { input, ...(cardId ? { cardId } : {}), ...(handoff ? { handoff } : {}) } })
  }
  beginJiraWork(key: string, kind: string, deadline?: number) {
    return this.change(values => { values[key] = { input: kind, jiraWork: { dispatched: false } } }, deadline)
  }
  putJiraWork(key: string, kind: string, dispatched: boolean, outcome?: JiraWorkOutcome, staged = false, destination?: string, history?: { total: number; last: string | null }, waitChangeReason?: string, deadline?: number) {
    return this.change(values => { values[key] = { input: kind, jiraWork: { dispatched, ...(waitChangeReason ? { waitChangeReason } : {}), ...(history ? { history } : {}), ...(destination ? { destination } : {}), ...(staged ? { staged } : {}), ...(outcome ? { outcome } : {}) } } }, deadline)
  }
  putDecisionTool(key: string, kind: 'answer_decision' | 'return_to_mate', decisionTool: DecisionToolReceiptState) {
    return this.change(values => { values[key] = { input: kind, decisionTool } })
  }
  putJiraAttachment(key: string, jiraAttachment: AttachmentReceiptState) {
    return this.change(values => { values[key] = { input: 'attach_work', jiraAttachment } })
  }
  putClawsonMerge(key: string, input: string, plan: ClawsonMergePlan, stagedCardId?: string) {
    return this.change(values => {
      const prior = values[key]
      // Keep the first prepared click and a receipt another process already finalized.
      if (prior && (prior.input !== input || !prior.clawsonMerge || !stagedCardId)) return prior
      return values[key] = { input, clawsonMerge: { plan: prior?.clawsonMerge?.plan ?? plan, stagedCardId } }
    })
  }
  remove(key: string) { return this.change(values => { delete values[key] }) }
  putReview(key: string, input: string, cardId: string, review: ReviewReceiptState) {
    return this.change(values => { values[key] = { input, cardId, review } })
  }
}
