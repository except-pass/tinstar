import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { releasedMergeSelection, askRecordSchema, askActionSelectionSchema, askSelectionInputSchema, conversationTurns, jsonBytes, askBody, inboxRequestId, type AskCapturedSelection, type AskRecord, type AskContext, type BridgeUpdate, type AskActionSelection, type AskSelectionInput } from '../../shared/ask'
import type { DecisionProposal } from '../../shared/decisionProposal'
import type { AskAction } from '../../shared/ask-actions'
import type { ClawsonMergeInput } from '../../shared/clawsonMerge'
import { normalizeAskReply } from './reply'

export class AskConflict extends Error {}
export class AskNotFound extends Error {}

/** One server owns this store. Atomic replacement and a serialized writer keep
 * retries and concurrent bridge/browser writes from losing accepted messages.
 * Ask history has no automatic pruning; it is independent of fleet-outbox.json.
 */
export class AskStore {
  private rows: AskRecord[] | null = null
  private writing: Promise<unknown> = Promise.resolve()
  constructor(private root: string, private now = () => new Date().toISOString()) {}
  private async load() {
    if (!this.rows) {
      try { this.rows = z.array(askRecordSchema).parse(JSON.parse(await readFile(join(this.root, 'ask-requests.json'), 'utf8'))) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.rows = []
      }
    }
    return this.rows
  }
  private change<T>(operation: (rows: AskRecord[]) => T | Promise<T>): Promise<T> {
    const task = this.writing.then(async () => {
      const rows = structuredClone(await this.load())
      const before = JSON.stringify(rows), result = await operation(rows)
      if (before === JSON.stringify(rows)) return result
      await mkdir(this.root, { recursive: true })
      const path = join(this.root, 'ask-requests.json'), temp = `${path}.${randomUUID()}.tmp`
      await writeFile(temp, JSON.stringify(rows), { mode: 0o600 })
      await rename(temp, path)
      this.rows = rows
      return result
    })
    this.writing = task.catch(() => undefined)
    return task
  }
  async proposalRecords() {
    return structuredClone((await this.load()).filter(row => !row.synthetic_id && !row.voice_outage && !row.published_proposal && row.reply?.decision_proposal))
  }
  async list(owner: string, syntheticId?: string) {
    await this.writing
    return structuredClone((await this.load()).filter(row => !row.voice_outage && row.owner === owner && row.synthetic_id === syntheticId))
  }
  async find(owner: string, requestId: string, syntheticId?: string) { return (await this.list(owner, syntheticId)).find(row => row.request_id === requestId) }
  create(owner: string, clientKey: string, question: string, context: AskContext, followUpTo?: string, capturedSelection?: AskCapturedSelection, syntheticId?: string, deliverViaBridge?: boolean) {
    return this.change(rows => {
      const previous = rows.find(row => row.owner === owner && (row.client_key === clientKey || row.client_key_aliases?.includes(clientKey)))
      if (previous) {
        if (previous.synthetic_id !== syntheticId || previous.deliver_via_bridge !== (deliverViaBridge ? true : undefined) || JSON.stringify(previous.captured_selection) !== JSON.stringify(capturedSelection) || previous.action_selection || previous.question !== question || previous.context.anchor.page_id !== context.anchor.page_id || previous.context.anchor.kind !== context.anchor.kind ||
          JSON.stringify(previous.context.target) !== JSON.stringify(context.target) ||
          (previous.follow_up_to !== undefined ? (followUpTo !== undefined || context.target?.kind !== 'decision') && previous.follow_up_to !== (followUpTo ?? null) : followUpTo && rows.find(row => row.request_id === followUpTo && row.owner === owner)?.conversation_id !== previous.conversation_id)) throw new AskConflict('Retry key belongs to another question')
        return previous
      }
      const parent = followUpTo ? rows.find(row => row.request_id === followUpTo && row.owner === owner && row.synthetic_id === syntheticId) : context.target?.kind === 'decision' ? rows.filter(row => row.owner === owner && row.synthetic_id === syntheticId && row.context.target?.kind === 'decision' && row.context.target.id === context.target!.id).at(-1) : null
      if (followUpTo && !parent) throw new AskNotFound('Original question unavailable')
      if (parent?.context.target?.kind === 'decision' && JSON.stringify(context.target) !== JSON.stringify(parent.context.target)) throw new AskConflict('Follow-up belongs to another decision request')
      const row = this.appendRequest(rows, owner, clientKey, question, parent?.context.target?.kind === 'decision' ? context : parent?.context ?? context, parent, undefined, capturedSelection)
      if (syntheticId) row.synthetic_id = syntheticId
      if (syntheticId && deliverViaBridge) row.deliver_via_bridge = true
      return row
    })
  }
  private appendRequest(rows: AskRecord[], owner: string, clientKey: string, question: string, context: AskContext, parent?: AskRecord | null, selection?: AskActionSelection, capturedSelection?: AskCapturedSelection) {
    const requestId = randomUUID(), at = this.now()
    const row: AskRecord = {
      request_id: requestId, conversation_id: parent?.conversation_id ?? requestId, owner, client_key: clientKey,
      follow_up_to: parent?.request_id ?? null, ...(selection ? { action_selection: selection } : {}),
      question, input_mode: 'text', context, ...(capturedSelection ? { captured_selection: capturedSelection } : {}), created_at: at, updated_at: at,
      status: 'sent', answered_at: null, note_id: null, announced: null, reply: null, reply_cursor: null, error: null, read_at: null, dismissed_at: null,
    }
    row.dispatch_body = askBody(row, conversationTurns(rows.filter(previous => previous.owner === owner && previous.conversation_id === row.conversation_id)))
    rows.push(row)
    return row
  }
  action(owner: string, requestId: string, action: 'read' | 'dismiss' | 'restore' | 'retry') {
    return this.change(rows => {
      const row = rows.find(row => row.request_id === requestId && row.owner === owner && !row.synthetic_id)
      if (!row) throw new AskNotFound('Question unavailable')
      if (action === 'read' && row.reply) row.read_at ??= this.now()
      if (action === 'restore' || action === 'dismiss') {
        const at = this.now()
        for (const turn of rows) {
          if (turn.owner !== owner || turn.synthetic_id || turn.conversation_id !== row.conversation_id) continue
          turn.dismissed_at = action === 'restore' ? null : turn.dismissed_at ?? at
          turn.updated_at = at
        }
      }
      if (action === 'retry' && !row.reply && !row.merge_selection) { row.status = row.note_id ? 'delivered' : 'sent'; row.error = null }
      row.updated_at = this.now()
      return row
    })
  }
  async conversation(conversationId: string, owner?: string, syntheticId?: string) {
    await this.writing
    const rows = (await this.load()).filter(row => row.synthetic_id === syntheticId && row.conversation_id === conversationId && (owner === undefined || row.owner === owner))
    if (!rows.length) throw new AskNotFound('Conversation unavailable')
    return { schema: 'tinstar.ask-conversation.v1' as const, conversation_id: conversationId,
      context: structuredClone(rows[0]!.context), turns: structuredClone(conversationTurns(rows)), omitted: null }
  }
  /** Chunk 2 supplies canonical membership lookup from its typed reply actions.
   * The callback runs inside the writer lock; no browser instruction is trusted.
   * A selection is a new bridge request, never an action executed by Tin Star. */
  createActionSelection(owner: string, input: AskSelectionInput, lookupAction: (answer: AskRecord, actionId: string, proposals: Array<{ answer_id: string; value: DecisionProposal }>) => AskAction | undefined | Promise<AskAction | undefined>, published?: (answerId: string) => Promise<{ context: AskContext; proposal: DecisionProposal } | undefined>, captureMerge?: (action: AskAction, operationId: string) => Promise<ClawsonMergeInput>) {
    const selectionInput = askSelectionInputSchema.parse(input)
    return this.change(async rows => {
      const { answer_id: answerId, action_id: actionId, client_key: clientKey } = selectionInput
      const previous = rows.find(row => row.owner === owner && (row.client_key === clientKey || row.client_key_aliases?.includes(clientKey)))
      if (previous) {
        if (previous.action_selection?.answer_id !== answerId || previous.action_selection.action_id !== actionId) throw new AskConflict('Retry key belongs to another selection')
        return previous
      }
      let answer = rows.find(row => row.owner === owner && row.request_id === answerId && !row.synthetic_id)
      if (!answer && published) {
        const source = await published(answerId)
        if (source) {
          // Import the verified publication as an assistant answer in this exact
          // request's existing thread. It never creates a fictional owner turn.
          const parent = rows.filter(row => row.owner === owner && !row.synthetic_id && row.context.target?.kind === 'decision' && row.context.target.id === source.context.target!.id).at(-1)
          answer = this.appendRequest(rows, owner, randomUUID(), source.proposal.question, source.context, parent)
          answer.request_id = answerId
          if (!parent) answer.conversation_id = randomUUID()
          answer.published_proposal = true
          answer.status = 'answered'; answer.answered_at = source.proposal.published_at
          answer.reply = { summary: source.proposal.question, detail: source.proposal.rationale, references: source.proposal.references,
            suggested_actions: source.proposal.actions, decision_proposal: source.proposal }
          answer.dispatch_body = undefined
        }
      }
      if (!answer?.reply) throw new AskNotFound('Original answer unavailable')
      // Both same-key retries and another device's same-action retry recover the
      // original request even after its answer is superseded by a later reply.
      const consumed = rows.find(row => row.owner === owner && row.action_selection?.answer_id === answerId && !releasedMergeSelection(row))
      if (consumed) {
        if (consumed.action_selection!.action_id !== actionId) throw new AskConflict('Another action was already selected for this answer')
        ;(consumed.client_key_aliases ??= []).push(clientKey)
        return consumed
      }
      const proposals = rows.filter(row => row.owner === owner && row.synthetic_id === answer.synthetic_id && row.context.target?.kind === 'decision' && row.context.target.id === answer.context.target?.id && row.reply?.decision_proposal?.request_key === answer.context.target?.id).map(row => ({ answer_id: row.request_id, value: row.reply!.decision_proposal! }))
      if (answer.context.target?.kind !== 'decision') {
        const replies = conversationTurns(rows.filter(row => row.owner === owner && row.conversation_id === answer.conversation_id)).filter(turn => turn.role === 'assistant')
        if (replies.at(-1)?.request_id !== answerId) throw new AskConflict('Answer has been superseded')
      }
      const action = await lookupAction(structuredClone(answer), actionId, proposals)
      if (!action || action.id !== actionId) throw new AskNotFound('Action unavailable in the saved answer')
      const selection = askActionSelectionSchema.parse({ selection_id: randomUUID(), answer_id: answerId, action_id: action.id,
        instruction: action.instruction, label: action.label, actor: owner, selected_at: this.now() })
      const mergeInput = action.merge ? await captureMerge?.(action, selection.selection_id) : undefined
      if (action.merge && !mergeInput) throw new AskConflict('Merge handoff unavailable')
      const row = this.appendRequest(rows, owner, clientKey, selection.instruction, answer.context, answer, selection)
      if (mergeInput) row.merge_selection = { input: mergeInput }
      return row
    })
  }
  deliverMerge(owner: string, requestId: string, send: (input: ClawsonMergeInput) => Promise<{ url: string; message: string } | { blocked: string }>) {
    return this.change(async rows => {
      const row = rows.find(row => row.owner === owner && row.request_id === requestId)
      if (!row?.merge_selection) throw new AskNotFound('Merge selection unavailable')
      if (!row.merge_selection.receipt && !releasedMergeSelection(row)) {
        const result = await send(row.merge_selection.input)
        if ('blocked' in result) {
          row.status = 'failed'; row.outcome = 'blocked'; row.error = result.blocked
        } else {
          row.merge_selection.receipt = result
          row.status = 'delivered'
        }
        row.updated_at = this.now()
      }
      return row
    })
  }
  /** Request-time availability drives one durable notice per outage. Replies
   * and repeated clicks do not clear the latch; a present model does. */
  voiceModelAvailable(available: boolean) {
    return this.change(rows => {
      const open = rows.find(row => row.voice_outage?.resolved_at === null)
      if (available) {
        if (open) { open.voice_outage!.resolved_at = this.now(); open.updated_at = this.now() }
      } else if (!open) {
        const row = this.appendRequest(rows, 'tinstar-system', randomUUID(), 'Local English voice model is missing.', {
          anchor: { kind: 'work', page_id: 'voice-model', label: 'Voice input availability', url: null, observed_at: this.now(), freshness: 'fresh', expires_at: null },
          view: { scene: 'overview' },
        })
        row.voice_outage = { resolved_at: null }
        row.dispatch_body = `Tin Star SYSTEM VOICE MODEL NOTICE. This is a server availability notice, not an owner question or approval. The local English voice model is missing at request time. Restore it on the Tin Star server and verify voice input. Text input remains available; no user action is needed. First Mate owns investigation under its existing permissions; Tin Star grants no new permissions. Reply through the normal Ask bridge.\n${JSON.stringify({ request_id: row.request_id, problem: 'voice-model-missing', observed_at: row.created_at })}`
      }
    })
  }
  async bridgeWork(syntheticId?: string, systemDeliveryEnabled = true, recoverMerge?: (input: ClawsonMergeInput, owner: string) => Promise<{ url: string; message: string } | { blocked: string }>, acceptsProbes = false) {
    // Persist legacy payloads on first dispatch too. Capturing under the writer
    // lock freezes each note body before a puller can save it and lose its ack.
    const visibleOnBridge = (row: AskRecord) => syntheticId === undefined ? (!row.synthetic_id || row.deliver_via_bridge === true) : row.synthetic_id === syntheticId
    const eligible = (row: AskRecord) => {
      if (!visibleOnBridge(row) || row.merge_selection || row.deliver_via_bridge && !acceptsProbes) return false
      // System notices have no owner Retry button. Reoffer failed capture/wake
      // on the normal bridge poll with the same idempotent inbox request ID.
      if (row.voice_outage) return systemDeliveryEnabled && row.voice_outage.resolved_at === null && !row.reply && row.announced !== true
      return row.status === 'sent' || row.status === 'delivered' && row.announced === false && !row.error
    }
    const collect = (rows: AskRecord[]) => {
      const probe = rows.find(row => row.deliver_via_bridge && eligible(row))
      const pending: { request_id: string; inbox_request_id: string; body: string }[] = []
      for (const row of rows) {
        if (row.deliver_via_bridge || !eligible(row)) continue
        row.dispatch_body ??= askBody(row, conversationTurns(rows.slice(0, rows.indexOf(row)).filter(previous => previous.owner === row.owner && previous.conversation_id === row.conversation_id)))
        const entry = { request_id: row.request_id, inbox_request_id: inboxRequestId(row.request_id), body: row.dispatch_body }
        // Includes outer JSON escaping. The old Mac puller reads at most 2 MiB.
        if (pending.length && (pending.length >= 50 || jsonBytes(pending) + jsonBytes(entry) > 1024 * 1024)) break
        pending.push(entry)
      }
      const probePending = probe ? [{ request_id: probe.request_id, inbox_request_id: inboxRequestId(probe.request_id), body: '', synthetic_probe: true as const }] : []
      return { pending: [...probePending, ...pending], tracked: rows.filter(row => row.synthetic_id === syntheticId && !row.deliver_via_bridge && (!row.voice_outage || systemDeliveryEnabled && row.voice_outage.resolved_at === null) && row.note_id && !row.reply).map(row => ({ request_id: row.request_id, note_id: row.note_id })) }
    }
    await this.writing
    if (recoverMerge) for (const row of await this.load()) {
      if (row.synthetic_id === syntheticId && row.merge_selection && !row.merge_selection.receipt && !releasedMergeSelection(row)) {
        await this.deliverMerge(row.owner, row.request_id, input => recoverMerge(input, row.owner)).catch(() => undefined)
      }
    }
    const rows = await this.load()
    return rows.some(row => !row.deliver_via_bridge && eligible(row) && row.dispatch_body === undefined) ? this.change(collect) : collect(rows)
  }
  removeSynthetic(syntheticId: string) {
    return this.change(rows => {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.synthetic_id === syntheticId) rows.splice(i, 1)
    })
  }
  ingest(update: BridgeUpdate, syntheticId?: string, acceptsProbes = false) {
    return this.change(rows => {
      const row = rows.find(row => row.request_id === update.request_id && (syntheticId === undefined ? (!row.synthetic_id || row.deliver_via_bridge === true) : row.synthetic_id === syntheticId))
      const probeReceipt = acceptsProbes && update.note?.id === 'probe-' + update.request_id &&
        update.note.request_id === inboxRequestId(update.request_id) && update.note.announced === true && !update.reply && !update.error
      if (!row && probeReceipt) return undefined
      if (!row) throw new AskNotFound('Unknown request')
      if (Boolean(row.deliver_via_bridge) !== probeReceipt) throw new AskConflict('Receipt does not match delivery mode')
      if (update.note) {
        if (update.note.request_id !== inboxRequestId(row.request_id) || row.note_id && row.note_id !== update.note.id ||
          rows.some(other => other.request_id !== row.request_id && other.note_id === update.note!.id)) throw new AskConflict('Note does not match request')
        row.note_id = update.note.id
        // A delayed capture result may not overwrite a repaired wake or an answer.
        row.announced = row.announced === true || update.note.announced === true ? true : update.note.announced
        if (row.synthetic_id && row.deliver_via_bridge && probeReceipt) row.puller_delivered_at = this.now()
        if (!row.reply) { row.status = 'delivered'; row.error = row.announced === false ? 'First Mate saved the question but was not woken. Retry delivery.' : null }
      }
      if (update.reply) {
        if (update.reply.id !== row.note_id) throw new AskConflict('Reply does not match saved note')
        if (row.reply_cursor && BigInt(update.reply.cursor) <= BigInt(row.reply_cursor)) return row
        // fm-inbox permits one immutable answer per note. A later conflicting
        // answer is a protocol error, never a silent overwrite of read history.
        if (row.reply) throw new AskConflict('Answer already recorded')
        let parsed: unknown
        try { parsed = JSON.parse(update.reply.body) } catch { /* ordinary primary text reply */ }
        if (parsed && typeof parsed === 'object' && 'schema' in parsed && parsed.schema === 'tinstar.ask-reply.v1') {
          if (!('request_id' in parsed) || parsed.request_id !== row.request_id) throw new AskConflict('Structured reply request does not match')
          row.reply = normalizeAskReply(parsed as Record<string, unknown>, update.reply.body)
        } else {
          row.reply = { summary: update.reply.body.slice(0, 240), detail: update.reply.body, references: [], suggested_actions: [] }
        }
        if (row.action_selection && row.reply.outcome) row.outcome = row.reply.outcome
        row.reply_cursor = update.reply.cursor
        row.status = 'answered'; row.answered_at = update.reply.at; row.read_at = null; row.dismissed_at = null; row.error = null
      }
      if (update.error && !row.reply && !(row.note_id && update.error === 'capture-failed')) {
        row.error = update.error === 'wake-failed' ? 'First Mate saved the question but was not woken. Retry delivery.' : 'First Mate could not receive the question. Retry delivery.'
        if (!row.note_id) row.status = 'failed'
      }
      row.updated_at = this.now()
      return row
    })
  }
}
