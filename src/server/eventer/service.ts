import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  EVENTER_CONTRACT_SCHEMA,
  eventerFamilies,
  type EventerCondition,
  type EventerListenerAction,
  type EventerSourceHealth,
} from '../../shared/eventer'
import { currentOriginAllowlist } from '../api/originAllowlist'
import { resolveCorsHeaders } from '../api/cors'
import { fail, ok } from '../api/envelope'
import { getConfigRoot } from '../configRoot'
import type { EventerCallerIdentity } from '../reconciliation/callerGrants'
import type { EventerConfig } from '../reconciliation/config'
import { privateCredential } from '../reconciliation/credentials'
import { validateCardWaitBlockInput, JiraWorkInputError, type JiraWaitListener, type JiraWaitManualException } from '../reconciliation/jiraWorkRules'
import { privatePeer } from '../reconciliation/mcp'
import { secretEquals } from '../reconciliation/sessions'
import { startEventerRuntime, syncFromLocalJournal } from './broker'
import { boardObservationToSync } from './boardCards'
import type { Observation } from '../reconciliation/observation'
import type { JiraRemoval } from '../reconciliation/jiraWork'
import type { WorkData } from '../reconciliation/workReader'
import { EventerDeliveryDispatcher, type DeliveryDispatcherOptions, type InboxBrokerHandle } from './delivery'
import { Publisher } from './publish'
import { eventsToolSchema, subscriptionsToolSchema, type EventsToolInput, type SubscriptionsToolInput } from './schemas'
import {
  EventerAuthorizationError,
  EventerNotFoundError,
  EventerOperationConflictError,
  EventerStateTransitionError,
  EventerStore,
  EventerValidationError,
  type StoredDeliveryRecord,
} from './store'
import type { CardWaitAdapter, CardWaitBlocker, CardWaitIntent, ResolvedTargetBinding } from './types'

export type CardWaitFaultStep = 'after_intent' | 'after_pending' | 'after_card_write' | 'after_readback'

interface BlockCardWaitInput {
  card_id: string
  operation_id: string
  actor: string
  blocker: CardWaitBlocker
  next_check_in: string
  reason?: string
  evidence?: string
  listener?: JiraWaitListener
  manual_exception?: JiraWaitManualException
}

export interface EventerServiceOptions {
  readOnly?: boolean
  configRoot?: string
  now?: () => number
  dispatcherOptions?: DeliveryDispatcherOptions
  tickIntervalMs?: number
  cardWaitAdapter?: CardWaitAdapter
  onCardWaitStep?: (step: CardWaitFaultStep, operationId: string) => void | Promise<void>
}

const builtinFamilyCatalog = [
  {
    family: 'jira',
    event_types: ['ticket.created', 'ticket.status.changed', 'ticket.owner.changed', 'ticket.blockerCondition.changed', 'ticket.comment.created', 'ticket.dependency.changed', 'ticket.actor.waiting', 'ticket.tend.wake'],
    fields: ['issue_id', 'issue_key', 'status', 'owner', 'field', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'firstmate',
    event_types: ['task.observed', 'task.pull_requests.observed', 'worker.observed', 'worker.spawned', 'worker.waiting', 'worker.finished', 'worker.failed', 'worker.cancelled', 'worker.inventory.entered', 'worker.inventory.left'],
    fields: ['task_id', 'spawn_gen', 'state', 'current_state', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'github',
    event_types: ['pr.updated', 'pr.merged', 'pr.checks.completed', 'tag.pushed'],
    fields: ['repo', 'pr_number', 'base_branch', 'state', 'tag', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'ci',
    event_types: ['tinstar.coordinator.workflow.completed', 'batch.nightly.completed'],
    fields: ['conclusion', 'passed', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'release',
    event_types: ['cmsandbox.release.deployed'],
    fields: ['repo', 'tag', 'outcome', 'publishedRevision', 'status', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'deployment',
    event_types: ['deployment.running.observed', 'deployment.revision.changed'],
    fields: ['revision', 'lifecycle', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'guardian',
    event_types: ['guardian.state.observed'],
    fields: ['online', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'resource',
    event_types: ['resource.state.observed', 'round.completed'],
    fields: ['calibrated', 'online', 'clean', 'environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'timer',
    event_types: ['timer.fired'],
    fields: ['environment', 'subject.type', 'subject.id', 'source_id'],
  },
  {
    family: 'routing',
    event_types: ['mate.migration.recorded'],
    fields: ['environment', 'subject.type', 'subject.id', 'source_id'],
  },
] as const

function namedWakeTypes(condition: EventerCondition): string[] {
  if (condition.type === 'next_occurrence' || condition.type === 'count') {
    return condition.event_type ? [condition.event_type] : []
  }
  if (condition.type === 'current_state') return [condition.topic]
  if (condition.type === 'all_of' || condition.type === 'any_of') {
    return condition.parts.flatMap(part => part.kind === 'current_truth' ? [part.topic] : part.kind === 'event_in_window' && part.event_type ? [part.event_type] : [])
  }
  return []
}

function grantTargetId(mate: string, home: string): string {
  return 'target:grant:' + createHash('sha256').update(JSON.stringify([mate, home])).digest('hex')
}

function toRecipientTarget(target: EventerConfig['targets'][number]): ResolvedTargetBinding {
  if (target.kind === 'mate') {
    return {
      recipient: {
        target_id: target.target_id,
        kind: 'mate',
        mate: target.mate,
        home: target.home,
        display_name: target.display_name ?? target.mate,
      },
      local: target.local,
      home: target.home,
    }
  }
  if (target.kind === 'endpoint') {
    return {
      recipient: {
        target_id: target.target_id,
        kind: 'endpoint',
        endpoint_id: target.endpoint_id,
        url: target.url,
        display_name: target.display_name ?? target.endpoint_id,
      },
      webhookUrl: target.url,
      webhookTokenFile: target.tokenFile,
    }
  }
  return {
    recipient: {
      target_id: target.target_id,
      kind: 'bot',
      bot_id: target.bot_id,
      route: target.route,
      display_name: target.display_name ?? target.bot_id,
    },
    local: target.local,
    home: target.home,
    webhookUrl: target.webhookUrl,
    webhookTokenFile: target.webhookTokenFile,
  }
}

function deadlineForLifetime(lifetime: { kind: string; deadline_at?: string; expires_at?: string }): string | null {
  if (lifetime.kind === 'once_with_deadline') return lifetime.deadline_at ?? null
  if (lifetime.kind === 'until_date') return lifetime.expires_at ?? null
  return null
}

function buildDeliveryInspection(record: StoredDeliveryRecord) {
  return {
    ...record.delivery,
    action_kind: record.action_kind,
  }
}

export class EventerService {
  readonly store: EventerStore
  readonly dispatcher: EventerDeliveryDispatcher
  private readonly configRoot: string
  private readonly now: () => number
  private readonly tickIntervalMs: number
  private readonly cardWaitOperations = new Map<string, Promise<unknown>>()
  private readonly targetsById = new Map<string, ResolvedTargetBinding>()
  private readonly onCardWaitStep?: (step: CardWaitFaultStep, operationId: string) => void | Promise<void>
  private cardWaitAdapter?: CardWaitAdapter
  private inboxBroker?: InboxBrokerHandle
  private readonly publisher?: Publisher
  private stopRuntime?: () => void

  constructor(readonly config: EventerConfig, options: EventerServiceOptions = {}) {
    this.configRoot = options.configRoot ?? getConfigRoot()
    this.now = options.now ?? Date.now
    this.tickIntervalMs = options.tickIntervalMs ?? 1_000
    this.cardWaitAdapter = options.cardWaitAdapter
    this.onCardWaitStep = options.onCardWaitStep
    this.store = new EventerStore({
      dbPath: config.dbPath,
      journalPath: config.journalPath,
      cardNotices: config.cardNotices,
      readOnly: options.readOnly,
      configRoot: this.configRoot,
      maxEvents: config.retention.maxEvents,
      maxDeltas: config.retention.maxDeltas,
      maxAgeMs: config.retention.maxAgeMs,
      processedRetentionMs: config.retention.processedRetentionMs,
      closedWatchRetentionMs: config.retention.closedWatchRetentionMs,
      now: this.now,
    })
    if (config.publish?.enabled && !options.readOnly) {
      this.publisher = new Publisher(config.publish, this.store, this.now, id => this.resolveTarget(id))
    }
    for (const t of config.targets) {
      const bound = toRecipientTarget(t)
      this.targetsById.set(bound.recipient.target_id, bound)
      if (!options.readOnly) this.store.upsertTarget(bound.recipient)
    }
    this.dispatcher = new EventerDeliveryDispatcher(this.store, {
      maxAttempts: config.delivery.maxAttempts,
      initialBackoffMs: config.delivery.initialBackoffMs,
      maxBackoffMs: config.delivery.maxBackoffMs,
      timeoutMs: config.delivery.timeoutMs,
      now: this.now,
      getInboxBroker: () => this.inboxBroker,
      targetResolver: id => this.resolveTarget(id),
      getCardWaitAdapter: () => this.cardWaitAdapter,
      ...options.dispatcherOptions,
    })
  }

  get requireWaitRegistration(): boolean {
    return this.config.requireWaitRegistration
  }

  setCardWaitAdapter(adapter: CardWaitAdapter): void {
    this.cardWaitAdapter = adapter
  }

  getCardWaitAdapter(): CardWaitAdapter | undefined {
    return this.cardWaitAdapter
  }

  private resolveTarget(id: string): ResolvedTargetBinding | undefined {
    const configured = this.targetsById.get(id)
    if (configured || !id.startsWith('target:grant:')) return configured
    const recipient = this.store.getTarget(id)
    return recipient?.kind === 'mate' && id === grantTargetId(recipient.mate, recipient.home) ? { recipient } : undefined
  }

  start(brokerSeed?: string): void {
    if (this.stopRuntime) return
    this.stopRuntime = startEventerRuntime(this.config, this.store, this.dispatcher, {
      seed: brokerSeed,
      now: this.now,
      tickIntervalMs: this.tickIntervalMs,
      observe: signal => this.publisher?.tick(signal),
      targetResolver: id => this.resolveTarget(id),
      onInboxBroker: handle => { this.inboxBroker = handle },
    })
    void this.recoverPendingCardWaits().catch(() => {})
  }

  stop(): void {
    this.stopRuntime?.()
    this.stopRuntime = undefined
    this.store.close()
  }

  isCardWaitClaimed(cardId: string, generation: string): boolean {
    return this.store.isCardWaitClaimed(cardId, generation)
  }

  syncBoardObservation(observation: Observation<WorkData>, removed?: JiraRemoval): void {
    const nowMs = this.now()
    if (removed !== undefined) this.store.removeJiraCards(removed, nowMs)
    this.store.syncBoardCards(boardObservationToSync(observation, nowMs), nowMs)
  }

  retireCardWait(cardId: string, reason: string, options: { exceptListenerId?: string; cancelMatchedPending?: boolean } = {}): string[] {
    return this.store.retireCardWaitListeners(cardId, reason, options, this.now())
  }

  private async armCardWait(operationId: string) {
    const armed = this.store.armCardWaitListener(operationId, this.now(), id => this.resolveTarget(id))
    for (const delivery of armed.deliveries) {
      if (delivery.status === 'pending' || delivery.status === 'retrying') {
        await this.dispatcher.deliverOne(delivery.delivery_id)
      }
    }
    return armed
  }

  private stoppedCardWait(intent: CardWaitIntent) {
    const cancelled = intent.phase === 'cancelled'
    const reason = intent.status_reason ?? (cancelled ? 'Card wait operation was cancelled' : 'Card wait registration failed')
    const listener = cancelled ? null : this.store.getListener(intent.listener_id)
    return {
      outcome: 'not-saved' as const, code: 'invalid-work' as const,
      operation_id: intent.operation_id, card_id: intent.card_id,
      status: cancelled ? 'cancelled' as const : 'failed_to_arm' as const,
      status_reason: reason, message: reason,
      ...(listener ? { listener } : {}),
    }
  }

  private failChangedWait(intent: CardWaitIntent, reason: string) {
    const failed = this.store.failCardWaitIntent(intent.operation_id, reason, this.now())
    return {
      outcome: 'not-saved' as const, code: 'invalid-work' as const,
      operation_id: intent.operation_id, card_id: intent.card_id,
      status: 'failed_to_arm' as const, status_reason: reason, message: reason,
      ...(failed.listener ? { listener: failed.listener } : {}),
      repair: 'Inspect the changed card before registering a new wait.',
    }
  }

  private async withCardWaitOperation<T>(operationId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.cardWaitOperations.get(operationId) ?? Promise.resolve()
    const task = previous.then(run, run)
    this.cardWaitOperations.set(operationId, task)
    try {
      return await task
    } finally {
      if (this.cardWaitOperations.get(operationId) === task) this.cardWaitOperations.delete(operationId)
    }
  }

  async recoverPendingCardWaits(): Promise<void> {
    const adapter = this.cardWaitAdapter
    if (!adapter) return
    for (const { operation_id } of this.store.listRecoverableCardWaitIntents()) {
      await this.withCardWaitOperation(operation_id, async () => {
        const intent = this.store.getCardWaitIntent(operation_id)
        if (!intent || (intent.phase !== 'card_written' && intent.phase !== 'listener_pending')) return
        const readBack = await adapter.readBackCardWait(intent.card_id, intent.blocker, intent.next_check_in,
          intent.phase === 'listener_pending' ? intent : undefined)
        if (readBack.status === 'unavailable') return
        if (readBack.status === 'not_waiting') {
          if (intent.phase === 'card_written') {
            this.failChangedWait(intent, readBack.reason)
          } else {
            const pre = await adapter.readPreWaitCard(intent.card_id, intent.blocker, intent.next_check_in).catch(() => null)
            if (pre && (pre.status !== intent.expected_from_status || pre.owner !== intent.expected_owner ||
                (!pre.matches_requested_wait && pre.wait_generation !== intent.pre_wait_generation))) {
              this.failChangedWait(intent, readBack.reason)
            }
          }
          return
        }
        if (readBack.owner !== intent.expected_owner || (intent.phase === 'card_written' && readBack.wait_generation !== intent.wait_generation)) {
          this.failChangedWait(intent, 'Card owner or wait generation changed before arming.')
          return
        }
        if (intent.phase === 'listener_pending') {
          this.store.markCardWaitWritten(intent.operation_id, readBack.wait_generation, readBack.card_key, this.now())
        }
        await this.armCardWait(intent.operation_id)
      })
    }
  }

  blockCardWait(input: BlockCardWaitInput, caller: EventerCallerIdentity) {
    return this.withCardWaitOperation(input.operation_id, () => this.performBlockCardWait(input, caller))
  }

  private async performBlockCardWait(input: BlockCardWaitInput, caller: EventerCallerIdentity) {
    const adapter = this.cardWaitAdapter
    if (!adapter) {
      return {
        outcome: 'not-saved' as const,
        code: 'jira-unavailable' as const,
        operation_id: input.operation_id,
        card_id: input.card_id,
        message: 'Card wait integration is unavailable because Jira work mode is not configured.',
      }
    }

    try {
      validateCardWaitBlockInput(input, this.now())
    } catch (error) {
      const msg = error instanceof JiraWorkInputError || error instanceof Error ? error.message : 'Invalid card wait input'
      return {
        outcome: 'not-saved' as const,
        code: 'invalid-work' as const,
        operation_id: input.operation_id,
        card_id: input.card_id,
        status: 'failed_to_arm' as const,
        status_reason: msg,
        message: msg,
      }
    }

    const conflict = this.store.manualWaitConflict(input, input.actor)
    if (conflict) return conflict

    // Explicit manual exception (no Eventer listener registered).
    if (input.manual_exception) {
      let pre
      try {
        pre = await adapter.readPreWaitCard(input.card_id, input.blocker, input.next_check_in)
      } catch (error) {
        return {
          outcome: 'not-saved' as const,
          code: 'jira-unavailable' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          message: error instanceof Error ? error.message : 'Unable to read card before Block.',
        }
      }
      const auditReason = [
        input.reason,
        `Manual wait exception: condition="${input.manual_exception.condition}" | reason="${input.manual_exception.reason}" | accountable_owner="${input.manual_exception.owner}" | next_check_in="${input.next_check_in}"`,
      ].filter(Boolean).join('\n')
      const write = await adapter.writeConditionalBlockWait({
        card_id: input.card_id,
        operation_id: input.operation_id,
        actor: input.actor,
        blocker: input.blocker,
        next_check_in: input.next_check_in,
        reason: auditReason,
        evidence: input.evidence,
        expected_from_status: pre.status,
        expected_owner: pre.owner,
        expected_pre_wait_generation: pre.wait_generation,
      })
      if (write.outcome !== 'saved') return { ...write, operation_id: input.operation_id, card_id: input.card_id }
      const nowIso = new Date(this.now()).toISOString()
      const exceptionRecord = this.store.recordManualWaitException({
        operation_id: input.operation_id,
        card_id: input.card_id,
        card_key: write.card_key,
        wait_generation: write.wait_generation,
        blocker: input.blocker,
        condition: input.manual_exception.condition,
        reason: input.manual_exception.reason,
        owner: input.manual_exception.owner,
        next_check_in: input.next_check_in,
        recorded_by: input.actor,
        recorded_at: nowIso,
        active: true,
      }, this.now())
      if ('outcome' in exceptionRecord) return exceptionRecord
      return {
        outcome: 'saved' as const,
        code: write.code,
        card: write.card,
        wait: {
          card_id: input.card_id,
          card_key: write.card_key,
          wait_generation: write.wait_generation,
          blocker: input.blocker,
          next_check_in: input.next_check_in,
          owner: write.owner,
        },
        manual_exception: exceptionRecord,
      }
    }

    if (!input.listener) {
      return {
        outcome: 'not-saved' as const,
        code: 'invalid-work' as const,
        operation_id: input.operation_id,
        card_id: input.card_id,
        message: 'A new Event wait requires either listener registration fields or an explicit manual_exception.',
      }
    }

    if (caller.verification !== 'proven') {
      const reason = caller.failureReason ?? 'Caller identity is not proven.'
      return {
        outcome: 'not-saved' as const,
        code: 'caller_not_proven' as const,
        operation_id: input.operation_id,
        card_id: input.card_id,
        status: 'failed_to_arm' as const,
        status_reason: reason,
        message: reason,
        what_to_do: 'Configure mcp.callerGrants with an owner-only callerTokenFile in config.json and send X-Tinstar-Caller-Authorization.',
      }
    }

    const actionKind = input.listener.action ?? 'wake_me'
    let targetBinding: ResolvedTargetBinding
    const wakeTarget = this.resolveWakeTarget(caller)
    if (wakeTarget.ok) {
      targetBinding = wakeTarget.binding
    } else if (actionKind === 'resolve_wait' && !(input.listener.lifetime?.kind === 'once_with_deadline' && input.listener.lifetime.notify_on_timeout)) {
      targetBinding = {
        recipient: {
          target_id: `target:caller:${caller.id}`,
          kind: 'bot',
          bot_id: caller.id,
          route: 'resolve_wait',
          display_name: caller.id,
        },
      }
    } else {
      return {
        outcome: 'not-saved' as const,
        code: wakeTarget.code,
        operation_id: input.operation_id,
        card_id: input.card_id,
        status: 'failed_to_arm' as const,
        status_reason: wakeTarget.reason,
        message: wakeTarget.reason,
        what_to_do: wakeTarget.whatToDo,
      }
    }

    const existingIntent = this.store.getCardWaitIntent(input.operation_id)
    let intent: CardWaitIntent
    let cardViewForResponse: unknown

    if (!existingIntent) {
      let pre
      try {
        pre = await adapter.readPreWaitCard(input.card_id, input.blocker, input.next_check_in)
      } catch (error) {
        return {
          outcome: 'not-saved' as const,
          code: 'jira-unavailable' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: error instanceof Error ? error.message : 'Unable to read Jira card before Block.',
          message: error instanceof Error ? error.message : 'Unable to read Jira card before Block.',
        }
      }

      if (actionKind === 'wake_me' && adapter.isOwnerAnotherHome(pre.owner, caller)) {
        const msg = `Card owner "${pre.owner ?? 'unassigned'}" belongs to another home; caller "${caller.id}" can only wake itself on its own card, and sending to third parties is refused.`
        return {
          outcome: 'not-saved' as const,
          code: 'owner_another_home' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: msg,
          message: msg,
        }
      }
      if (pre.status === 'Waiting For') {
        const msg = 'Block is unavailable from Waiting For; resolve or clear the existing wait first.'
        return {
          outcome: 'not-saved' as const,
          code: 'invalid-work' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: msg,
          message: msg,
        }
      }
      if (!pre.owner) {
        const msg = 'Choose an Owner before entering a work status.'
        return {
          outcome: 'not-saved' as const,
          code: 'invalid-work' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: msg,
          message: msg,
        }
      }
      if (pre.native_blocker_count > 0) {
        const msg = 'Remove the native Jira blocker before choosing an external blocker.'
        return {
          outcome: 'not-saved' as const,
          code: 'invalid-work' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: msg,
          message: msg,
        }
      }
      if (!pre.block_offered) {
        const msg = 'Jira does not offer the Block transition to Waiting For.'
        return {
          outcome: 'not-saved' as const,
          code: 'invalid-work' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: msg,
          message: msg,
        }
      }

      const lifetime = input.listener.lifetime ?? { kind: 'once' as const }
      const label = input.listener.label ?? `${pre.card_key}: ${input.blocker.target}`
      const actionMessage = actionKind === 'wake_me'
        ? (input.listener.message ?? `Wait satisfied on ${pre.card_key}: ${input.blocker.unblocks_when}`).slice(0, 4000)
        : input.listener.message
      const callerRecord = { id: caller.id, kind: caller.kind, verification: caller.verification } as const

      try {
        // Step 1: write the intent durably.
        const written = this.store.writeCardWaitIntent({
          operation_id: input.operation_id,
          jira_actor: input.actor,
          card_id: input.card_id,
          issue_id: pre.issue_id,
          card_key: pre.card_key,
          expected_from_status: pre.status,
          expected_owner: pre.owner,
          pre_wait_generation: pre.wait_generation,
          blocker: input.blocker,
          next_check_in: input.next_check_in,
          label,
          family: input.listener.family,
          condition: input.listener.condition,
          lifetime,
          action: {
            kind: actionKind,
            target_id: targetBinding.recipient.target_id,
            ...(actionMessage ? { message: actionMessage } : {}),
          },
          caller: callerRecord,
          target: targetBinding,
          waiting_on: {
            kind: input.blocker.type === 'Event' ? 'event' : 'person',
            label: input.blocker.target,
            id: input.blocker.target,
          },
        }, this.now())
        intent = written.intent
        cardViewForResponse = pre.card_view
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Card wait intent could not be recorded'
        const code = error instanceof EventerOperationConflictError ? 'operation_conflict' : 'invalid-work'
        return {
          outcome: 'not-saved' as const,
          code,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: message,
          message,
        }
      }

      try {
        await this.onCardWaitStep?.('after_intent', input.operation_id)
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Interrupted after recording intent'
        this.store.recordCardWaitPendingError(input.operation_id, msg, this.now())
        return {
          outcome: 'partially-saved' as const,
          code: 'unconfirmed' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'paused' as const,
          pending_phase: 'intent_written',
          status_reason: msg,
          message: msg,
          repair: `Retry transition_work with the same operation_id "${input.operation_id}" and arguments to register the listener and finish Block.`,
        }
      }
    } else {
      // Validate same payload on retry (detect operation_id conflict).
      const lifetime = input.listener.lifetime ?? { kind: 'once' as const }
      const label = input.listener.label ?? `${existingIntent.card_key}: ${input.blocker.target}`
      const actionMessage = actionKind === 'wake_me'
        ? (input.listener.message ?? `Wait satisfied on ${existingIntent.card_key}: ${input.blocker.unblocks_when}`).slice(0, 4000)
        : input.listener.message
      const callerRecord = { id: caller.id, kind: caller.kind, verification: caller.verification } as const
      try {
        const checked = this.store.writeCardWaitIntent({
          operation_id: input.operation_id,
          jira_actor: existingIntent.jira_actor,
          card_id: input.card_id,
          issue_id: existingIntent.issue_id,
          card_key: existingIntent.card_key,
          expected_from_status: existingIntent.expected_from_status,
          expected_owner: existingIntent.expected_owner,
          pre_wait_generation: existingIntent.pre_wait_generation,
          blocker: input.blocker,
          next_check_in: input.next_check_in,
          label,
          family: input.listener.family,
          condition: input.listener.condition,
          lifetime,
          action: {
            kind: actionKind,
            target_id: targetBinding.recipient.target_id,
            ...(actionMessage ? { message: actionMessage } : {}),
          },
          caller: callerRecord,
          target: targetBinding,
          waiting_on: existingIntent.waiting_on,
        }, this.now())
        intent = checked.intent
      } catch (error) {
        const message = error instanceof Error ? error.message : 'operation_id conflict'
        return {
          outcome: 'not-saved' as const,
          code: 'operation_conflict' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: 'failed_to_arm' as const,
          status_reason: message,
          message,
        }
      }

      if (intent.phase === 'armed') {
        const listener = this.store.getListener(intent.listener_id)!
        const deliveries = this.store.listDeliveriesForListener(listener.listener_id)
        const latestDelivery = deliveries[0]
        const pre = await adapter.readPreWaitCard(input.card_id, input.blocker, input.next_check_in).catch(() => null)
        const warning = this.unseenWakeWarning(listener.condition)
        return {
          outcome: 'saved' as const,
          code: 'already-saved' as const,
          duplicate_operation: true,
          ...(pre ? { card: pre.card_view } : {}),
          wait: {
            card_id: intent.card_id,
            card_key: intent.card_key,
            wait_generation: intent.wait_generation,
            blocker: intent.blocker,
            next_check_in: intent.next_check_in,
            owner: intent.expected_owner,
          },
          listener_id: listener.listener_id,
          revision: listener.revision,
          status: listener.status,
          status_reason: listener.status_reason,
          condition: listener.condition,
          target: intent.target.recipient,
          lifetime: listener.lifetime,
          armed_at: listener.armed_at,
          start: listener.armed_at,
          deadline_at: deadlineForLifetime(listener.lifetime),
          listener,
          ...(latestDelivery ? { delivery: latestDelivery } : {}),
          ...(warning ? { warning } : {}),
        }
      }
      if (intent.phase === 'failed' || intent.phase === 'cancelled') return this.stoppedCardWait(intent)
    }

    // Step 2: register the listener as pending with the wait identity.
    if (intent.phase === 'intent_written') {
      const pending = this.store.registerPendingCardWaitListener(input.operation_id, this.now())
      intent = pending.intent
      try {
        await this.onCardWaitStep?.('after_pending', input.operation_id)
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Interrupted after registering pending listener'
        this.store.recordCardWaitPendingError(input.operation_id, msg, this.now())
        return {
          outcome: 'partially-saved' as const,
          code: 'unconfirmed' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          listener_id: pending.listener.listener_id,
          status: pending.listener.status,
          pending_phase: 'listener_pending',
          status_reason: msg,
          message: msg,
          listener: pending.listener,
          repair: `Retry transition_work with the same operation_id "${input.operation_id}" and arguments to write the card and arm the listener without creating a second registration.`,
        }
      }
    }

    // Step 3 & Step 4: write card conditionally, then read it back.
    if (intent.phase === 'listener_pending') {
      const pendingWrite = (message: string) => {
        const pendingErr = this.store.recordCardWaitPendingError(input.operation_id, message, this.now())
        return {
          outcome: 'partially-saved' as const,
          code: 'unconfirmed' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: pendingErr.listener?.status ?? 'paused',
          pending_phase: 'listener_pending',
          status_reason: message,
          message,
          ...(pendingErr.listener ? { listener: pendingErr.listener } : {}),
          repair: `Retry transition_work with the same operation_id "${input.operation_id}" and arguments to confirm the card write and arm the listener without a second registration.`,
        }
      }
      let preCheck
      try {
        preCheck = await adapter.readPreWaitCard(intent.card_id, intent.blocker, intent.next_check_in)
      } catch (error) {
        return pendingWrite(error instanceof Error ? error.message : 'Unable to confirm Jira card before Block.')
      }
      if (preCheck.owner !== intent.expected_owner) return this.failChangedWait(intent, 'Card owner changed before arming.')
      const write = await adapter.writeConditionalBlockWait({
        card_id: intent.card_id,
        operation_id: input.operation_id,
        actor: intent.jira_actor,
        blocker: intent.blocker,
        next_check_in: intent.next_check_in,
        reason: input.reason,
        evidence: input.evidence,
        expected_from_status: intent.expected_from_status,
        expected_owner: intent.expected_owner,
        expected_pre_wait_generation: intent.pre_wait_generation,
      })
      if (write.outcome !== 'saved') {
        if (write.code === 'invalid-work' || write.code === 'owner-only') {
          const failed = this.store.failCardWaitIntent(input.operation_id, write.message, this.now())
          return {
            outcome: write.outcome,
            code: write.code,
            operation_id: input.operation_id,
            card_id: input.card_id,
            status: 'failed_to_arm' as const,
            status_reason: write.message,
            message: write.message,
            ...(failed.listener ? { listener: failed.listener } : {}),
            repair: 'Inspect the card and fix the precondition before retrying with a new operation_id.',
          }
        }
        return pendingWrite(write.message)
      }
      if (write.owner !== intent.expected_owner) return this.failChangedWait(intent, 'Card owner changed before arming.')
      cardViewForResponse = write.card

      try {
        await this.onCardWaitStep?.('after_card_write', input.operation_id)
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Interrupted after card write before readback'
        const pendingErr = this.store.recordCardWaitPendingError(input.operation_id, msg, this.now())
        return {
          outcome: 'partially-saved' as const,
          code: 'unconfirmed' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: pendingErr.listener?.status ?? 'paused',
          pending_phase: 'listener_pending',
          status_reason: msg,
          message: msg,
          ...(pendingErr.listener ? { listener: pendingErr.listener } : {}),
          repair: `Retry transition_work with the same operation_id "${input.operation_id}" and arguments to read back the card and arm the listener without rewriting Jira.`,
        }
      }

      const written = this.store.markCardWaitWritten(input.operation_id, write.wait_generation, write.card_key, this.now())
      intent = written.intent

      try {
        await this.onCardWaitStep?.('after_readback', input.operation_id)
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Interrupted after readback before arming'
        const pendingErr = this.store.recordCardWaitPendingError(input.operation_id, msg, this.now())
        return {
          outcome: 'partially-saved' as const,
          code: 'unconfirmed' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: pendingErr.listener?.status ?? 'paused',
          pending_phase: 'card_written',
          status_reason: msg,
          message: msg,
          ...(pendingErr.listener ? { listener: pendingErr.listener } : {}),
          repair: `Retry transition_work with the same operation_id "${input.operation_id}" and arguments to arm the listener without rewriting Jira.`,
        }
      }
    } else if (intent.phase === 'card_written') {
      const readBack = await adapter.readBackCardWait(intent.card_id, intent.blocker, intent.next_check_in)
      if (readBack.status === 'unavailable') {
        const pendingErr = this.store.recordCardWaitPendingError(input.operation_id, readBack.reason, this.now())
        return {
          outcome: 'partially-saved' as const,
          code: 'unconfirmed' as const,
          operation_id: input.operation_id,
          card_id: input.card_id,
          status: pendingErr.listener?.status ?? 'paused',
          pending_phase: 'card_written',
          status_reason: readBack.reason,
          message: readBack.reason,
          ...(pendingErr.listener ? { listener: pendingErr.listener } : {}),
          repair: `Retry transition_work with the same operation_id "${input.operation_id}" and arguments to confirm readback and arm the listener.`,
        }
      }
      if (readBack.status === 'not_waiting') return this.failChangedWait(intent, readBack.reason)
      if (readBack.owner !== intent.expected_owner || readBack.wait_generation !== intent.wait_generation) {
        return this.failChangedWait(intent, 'Card owner or wait generation changed before arming.')
      }
      cardViewForResponse = readBack.card
    }

    // Step 5: arm the listener (replays missed facts and checks current state).
    const armed = await this.armCardWait(input.operation_id)
    if (armed.intent.phase !== 'armed') return this.stoppedCardWait(armed.intent)
    const listener = armed.deliveries.length
      ? this.store.getListener(armed.listener.listener_id) ?? armed.listener
      : armed.listener
    const first = armed.deliveries[0]
    const delivery = first && (this.store.getDelivery(first.delivery_id)?.delivery ?? first)
    const warning = this.unseenWakeWarning(listener.condition)

    return {
      outcome: 'saved' as const,
      code: 'confirmed' as const,
      duplicate_operation: false,
      ...(cardViewForResponse ? { card: cardViewForResponse } : {}),
      wait: {
        card_id: armed.intent.card_id,
        card_key: armed.intent.card_key,
        wait_generation: armed.intent.wait_generation,
        blocker: armed.intent.blocker,
        next_check_in: armed.intent.next_check_in,
        owner: armed.intent.expected_owner,
      },
      listener_id: listener.listener_id,
      revision: listener.revision,
      status: listener.status,
      status_reason: listener.status_reason,
      condition: listener.condition,
      target: armed.intent.target.recipient,
      lifetime: listener.lifetime,
      armed_at: listener.armed_at,
      start: listener.armed_at,
      deadline_at: deadlineForLifetime(listener.lifetime),
      listener,
      ...(delivery ? { delivery } : {}),
      ...(warning ? { warning } : {}),
    }
  }

  private refreshJournalIfConfigured(): void {
    if (this.config.journalPath) {
      syncFromLocalJournal(this.store, this.config.journalPath, this.config.relayName, this.now())
    }
  }

  private resolveWakeTarget(caller: EventerCallerIdentity, requestedTargetId?: string):
    | { ok: true; binding: ResolvedTargetBinding }
    | { ok: false; code: string; reason: string; whatToDo: string } {
    if (caller.verification !== 'proven') {
      return {
        ok: false,
        code: 'caller_not_proven',
        reason: caller.failureReason ?? 'Caller identity is not proven.',
        whatToDo: 'Configure mcp.callerGrants with an owner-only callerTokenFile in config.json and send X-Tinstar-Caller-Authorization.',
      }
    }

    // Derive proven caller target from authenticated identity, never a caller-chosen name.
    let derived: ResolvedTargetBinding | undefined
    if (caller.mate) {
      derived = [...this.targetsById.values()].find(
        b => b.recipient.kind === 'mate' && b.recipient.mate === caller.mate,
      )
    }
    if (!derived && caller.home) {
      derived = {
        recipient: {
          target_id: grantTargetId(caller.mate ?? caller.id, caller.home),
          kind: 'mate',
          mate: caller.mate ?? caller.id,
          home: caller.home,
          display_name: caller.id,
        },
      }
    }
    if (!derived && !caller.mate) {
      derived = [...this.targetsById.values()].find(
        b => b.recipient.kind === 'mate' && b.recipient.mate === caller.id,
      )
    }
    if (!derived && caller.kind === 'cli') {
      const cliTarget = this.targetsById.get('target:cli')
      if (cliTarget && (!requestedTargetId || requestedTargetId === cliTarget.recipient.target_id)) {
        derived = cliTarget
      }
    }

    if (!derived) {
      return {
        ok: false,
        code: 'wake_target_unconfigured',
        reason: `No wake target is bound to proven caller "${caller.id}".`,
        whatToDo: 'Configure a matching mate/home on the caller grant or in reconciliation.eventer.targets.',
      }
    }

    if (requestedTargetId && requestedTargetId !== derived.recipient.target_id) {
      return {
        ok: false,
        code: 'wake_target_mismatch',
        reason: `wake_me cannot target "${requestedTargetId}" for caller "${caller.id}"; wake_me only wakes the caller's own proven target "${derived.recipient.target_id}".`,
        whatToDo: `Omit target_id or pass target_id "${derived.recipient.target_id}".`,
      }
    }

    return { ok: true, binding: derived }
  }

  waitComparisonReport() {
    return this.store.getWaitComparisonReport(this.now())
  }

  publishTool(rawInput: unknown, caller: EventerCallerIdentity) {
    return this.publisher?.tool(rawInput, caller) ?? { ok: false, message: 'Publishing is disabled on this server.' }
  }

  private inventory(sources: EventerSourceHealth[]) {
    const publishing = this.publisher?.catalog() ?? { enabled: false as const }
    return {
      publishing: 'types' in publishing
        ? {
            ...publishing,
            types: publishing.types.map(type => ({ ...type, last_seen_at: this.store.lastSeenAtForType(type.event_type) })),
          }
        : publishing,
      inventory: [
        ...eventerFamilies.map(family => {
          const reports = sources.filter(s => s.family === family)
          const status = family === 'timer' || reports.some(s => s.health === 'ok') ? 'available'
            : reports.some(s => s.health === 'stale') ? 'stale' : 'needs_operator'
          return { family, status }
        }),
        ...['CSIP event admission', 'Target snapshot creation', 'Utility cancellation'].map(name =>
          ({ name, status: 'unsupported', reason: 'No connected feed or approved observer.' })),
      ],
    }
  }

  eventsTool(rawInput: unknown) {
    const parsed = eventsToolSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false as const,
        code: 'invalid_input',
        message: parsed.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
      }
    }
    const input: EventsToolInput = parsed.data
    if (input.action === 'wait_report') {
      return { ok: true as const, ...this.waitComparisonReport() }
    }
    this.refreshJournalIfConfigured()
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()

    if (input.action === 'discover') {
      const snapshot = this.store.getSnapshot(nowMs, 20)
      const observedTypesByFamily = new Map<string, Set<string>>()
      const observedFieldsByFamily = new Map<string, Set<string>>()
      for (const entry of snapshot.recent_history) {
        if (!entry.event) continue
        const fam = entry.event.family
        if (!observedTypesByFamily.has(fam)) observedTypesByFamily.set(fam, new Set())
        if (!observedFieldsByFamily.has(fam)) observedFieldsByFamily.set(fam, new Set())
        if (entry.event.kind === 'fact') {
          observedTypesByFamily.get(fam)!.add(entry.event.event_type)
          for (const k of Object.keys(entry.event.fields ?? {})) observedFieldsByFamily.get(fam)!.add(k)
        } else {
          observedTypesByFamily.get(fam)!.add(entry.event.topic)
          for (const k of Object.keys(entry.event.state ?? {})) observedFieldsByFamily.get(fam)!.add(k)
        }
      }
      const families = builtinFamilyCatalog
        .filter(f => !input.family || f.family === input.family)
        .map(f => {
          const event_types = [...new Set([...f.event_types, ...(observedTypesByFamily.get(f.family) ?? [])])]
          return {
            family: f.family,
            event_types,
            last_seen_at: Object.fromEntries(event_types.map(type => [type, this.store.lastSeenAt(type)])),
            fields: [...new Set([...f.fields, ...(observedFieldsByFamily.get(f.family) ?? [])])],
          }
        })
      const sources = input.family
        ? snapshot.coverage.sources.filter((s: EventerSourceHealth) => s.family === input.family)
        : snapshot.coverage.sources
      return {
        ok: true as const,
        schema: EVENTER_CONTRACT_SCHEMA,
        server_time: nowIso,
        supported_families: eventerFamilies,
        families,
        condition_types: [
          'next_occurrence',
          'current_state',
          'all_of',
          'any_of',
          'date_time',
          'missing_expected_event',
          'count',
        ],
        filter_operators: ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'exists', 'contains'],
        lifetimes: ['once', 'once_with_deadline', 'until_date', 'until_cancelled'],
        actions: {
          enabled: ['wake_me', 'notify', 'webhook'],
          restricted: [{ kind: 'resolve_wait', via: 'transition_work (verb: "Block")', reason: 'Allowed only through transition_work Block; refused on standalone subscriptions' }],
          disabled: [{ kind: 'resolve_wait', reason: 'Disabled on standalone subscriptions; use transition_work Block' }],
        },
        targets: snapshot.targets,
        current_states: snapshot.current_states.filter(s => !input.family || s.family === input.family),
        sources,
        coverage_status: snapshot.coverage.status,
        ...this.inventory(snapshot.coverage.sources),
      }
    }

    if (input.action === 'sources') {
      const coverage = this.store.getCoverageSummary(nowMs)
      const sources = input.family
        ? coverage.sources.filter(s => s.family === input.family)
        : coverage.sources
      return {
        ok: true as const,
        schema: EVENTER_CONTRACT_SCHEMA,
        server_time: nowIso,
        coverage: { ...coverage, sources },
        ...this.inventory(coverage.sources),
      }
    }

    if (input.action === 'history') {
      const resume = this.store.getHistory({
        after: input.after,
        limit: input.limit ?? 50,
      }, nowMs)
      if (resume.status !== 'ok') return { ok: true as const, ...resume }
      const filtered = resume.entries.filter(entry => {
        if (input.kind && entry.kind !== input.kind) return false
        if (input.family && entry.event?.family !== input.family) return false
        if (input.event_type) {
          if (entry.event?.kind === 'fact' && entry.event.event_type !== input.event_type) return false
          if (entry.event?.kind === 'state' && entry.event.topic !== input.event_type) return false
          if (!entry.event) return false
        }
        return true
      })
      return {
        ok: true as const,
        ...resume,
        entries: filtered,
        next_cursor: resume.next_cursor,
      }
    }

    // inspect
    if (!input.event_id) {
      return { ok: false as const, code: 'invalid_input', message: 'event_id is required for inspect.' }
    }
    const entry = this.store.inspectHistoryEntry(input.event_id)
    if (entry) {
      return { ok: true as const, outcome: 'found' as const, entry }
    }
    const snapshot = this.store.getSnapshot(nowMs, 0)
    const state = snapshot.current_states.find(s => s.event_id === input.event_id || s.topic === input.event_id)
    if (state) {
      return { ok: true as const, outcome: 'found' as const, state }
    }
    return {
      ok: false as const,
      outcome: 'not_found' as const,
      code: 'not_found',
      message: `Event or cursor "${input.event_id}" was not found in retained history.`,
    }
  }

  async subscriptionsTool(rawInput: unknown, caller: EventerCallerIdentity) {
    const parsed = subscriptionsToolSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false as const,
        outcome: 'refused' as const,
        status: 'failed_to_arm' as const,
        code: 'invalid_input',
        message: parsed.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
      }
    }
    const input: SubscriptionsToolInput = parsed.data
    const nowMs = this.now()
    const callerRecord = { id: caller.id, kind: caller.kind, verification: caller.verification } as const

    if (input.action === 'list') {
      const listeners = this.store.listListeners({
        status: input.status,
        family: input.family,
        caller_id: input.caller_id,
        limit: input.limit ?? 100,
      })
      return { ok: true as const, listeners, total: listeners.length }
    }

    if (input.action === 'inspect') {
      if (!input.listener_id && !input.delivery_id) {
        return {
          ok: false as const,
          code: 'invalid_input',
          message: 'Provide listener_id or delivery_id to inspect.',
        }
      }
      if (input.delivery_id) {
        const record = this.store.getDelivery(input.delivery_id)
        if (!record) {
          return { ok: false as const, code: 'not_found', message: `Delivery "${input.delivery_id}" not found.` }
        }
        const listener = this.store.getListener(record.delivery.listener_id)
        return {
          ok: true as const,
          listener,
          delivery: buildDeliveryInspection(record),
          target: record.delivery.recipient,
        }
      }
      const listener = this.store.getListener(input.listener_id!)
      if (!listener) {
        return { ok: false as const, code: 'not_found', message: `Subscription "${input.listener_id}" not found.` }
      }
      const deliveries = this.store.listDeliveriesForListener(listener.listener_id)
      const target = this.resolveTarget(listener.action.target_id)?.recipient ?? deliveries[0]?.recipient ?? null
      return { ok: true as const, listener, target, deliveries }
    }

    if (caller.verification !== 'proven') {
      const reason = caller.failureReason ?? 'Caller identity is not proven.'
      return {
        ok: false as const,
        outcome: 'refused' as const,
        ...(input.action === 'create' ? { status: 'failed_to_arm' as const, status_reason: reason } : {}),
        code: 'caller_not_proven',
        message: reason,
        what_to_do: 'Configure mcp.callerGrants with an owner-only callerTokenFile in config.json and send X-Tinstar-Caller-Authorization.',
      }
    }

    if (input.action === 'create') {
      if (!input.operation_id || !input.label || !input.condition || !input.lifetime || !input.watch_action) {
        return {
          ok: false as const,
          outcome: 'refused' as const,
          status: 'failed_to_arm' as const,
          code: 'invalid_input',
          status_reason: 'create requires operation_id, label, condition, lifetime, and watch_action.',
          message: 'create requires operation_id, label, condition, lifetime, and watch_action.',
        }
      }
      if (input.card_binding !== undefined && input.card_binding !== null) {
        const reason = 'Standalone subscriptions refuse card_binding. For a Jira card wait, use transition_work with verb Block and a listener.'
        return {
          ok: false as const,
          outcome: 'refused' as const,
          status: 'failed_to_arm' as const,
          code: 'card_binding_disabled',
          status_reason: reason,
          message: reason,
          what_to_do: 'Omit card_binding for a standalone subscription.',
        }
      }
      if (input.watch_action.kind === 'resolve_wait') {
        const reason = 'Standalone subscriptions refuse resolve_wait. To resolve a card wait, use transition_work with verb Block and listener.action set to resolve_wait.'
        return {
          ok: false as const,
          outcome: 'refused' as const,
          status: 'failed_to_arm' as const,
          code: 'resolve_wait_disabled',
          status_reason: reason,
          message: reason,
          what_to_do: 'Use wake_me, notify, or webhook instead.',
        }
      }
      if (!input.watch_action.message) {
        const reason = `${input.watch_action.kind} action requires a message.`
        return {
          ok: false as const,
          outcome: 'refused' as const,
          status: 'failed_to_arm' as const,
          code: 'missing_message',
          status_reason: reason,
          message: reason,
          what_to_do: 'Provide watch_action.message.',
        }
      }

      let targetBinding: ResolvedTargetBinding
      if (input.watch_action.kind === 'wake_me') {
        const resolved = this.resolveWakeTarget(caller, input.watch_action.target_id)
        if (!resolved.ok) {
          return {
            ok: false as const,
            outcome: 'refused' as const,
            status: 'failed_to_arm' as const,
            code: resolved.code,
            status_reason: resolved.reason,
            message: resolved.reason,
            what_to_do: resolved.whatToDo,
          }
        }
        targetBinding = resolved.binding
      } else {
        if (!input.watch_action.target_id) {
          const reason = `${input.watch_action.kind} action requires target_id.`
          return {
            ok: false as const,
            outcome: 'refused' as const,
            status: 'failed_to_arm' as const,
            code: 'missing_target_id',
            status_reason: reason,
            message: reason,
            what_to_do: `Provide a configured target_id from events(action="discover"). Available targets: ${[...this.targetsById.keys()].join(', ') || 'none configured'}.`,
          }
        }
        const found = this.targetsById.get(input.watch_action.target_id)
        if (!found) {
          const reason = `Target "${input.watch_action.target_id}" is not an approved configured target.`
          return {
            ok: false as const,
            outcome: 'refused' as const,
            status: 'failed_to_arm' as const,
            code: 'unapproved_target',
            status_reason: reason,
            message: reason,
            what_to_do: `Choose a configured target_id: ${[...this.targetsById.keys()].join(', ') || 'none configured'}.`,
          }
        }
        if (input.watch_action.kind === 'webhook' && found.recipient.kind !== 'endpoint' && found.recipient.kind !== 'bot') {
          const reason = `Target "${input.watch_action.target_id}" (${found.recipient.kind}) cannot receive webhook actions.`
          return {
            ok: false as const,
            outcome: 'refused' as const,
            status: 'failed_to_arm' as const,
            code: 'incompatible_target',
            status_reason: reason,
            message: reason,
            what_to_do: 'Choose an endpoint or bot target for webhook actions.',
          }
        }
        targetBinding = found
      }

      const normalizedAction: EventerListenerAction = {
        kind: input.watch_action.kind,
        target_id: targetBinding.recipient.target_id,
        message: input.watch_action.message,
      }

      try {
        const reg = this.store.registerWatch({
          operation_id: input.operation_id,
          label: input.label,
          family: input.family,
          condition: input.condition,
          lifetime: input.lifetime,
          action: normalizedAction,
          caller: callerRecord,
          target: targetBinding,
        }, nowMs)

        let delivery = reg.delivery
        if (!reg.duplicate && delivery && (delivery.status === 'pending' || delivery.status === 'retrying')) {
          await this.dispatcher.deliverOne(delivery.delivery_id)
          delivery = this.store.getDelivery(delivery.delivery_id)?.delivery ?? delivery
        }

        const warning = this.unseenWakeWarning(input.condition)
        return {
          ok: true as const,
          outcome: reg.duplicate ? 'duplicate_operation' as const : reg.listener.status,
          duplicate_operation: reg.duplicate,
          listener_id: reg.listener.listener_id,
          revision: reg.listener.revision,
          status: reg.listener.status,
          status_reason: reg.listener.status_reason,
          condition: reg.listener.condition,
          target: reg.target,
          armed_at: reg.listener.armed_at,
          deadline_at: deadlineForLifetime(reg.listener.lifetime),
          listener: reg.listener,
          delivery,
          ...(warning ? { warning } : {}),
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Subscription could not be armed'
        const code = error instanceof EventerOperationConflictError ? 'operation_conflict'
          : error instanceof EventerValidationError ? 'validation_error'
            : 'failed_to_arm'
        return {
          ok: false as const,
          outcome: 'refused' as const,
          status: 'failed_to_arm' as const,
          code,
          status_reason: message,
          message,
          what_to_do: code === 'operation_conflict'
            ? 'Use a new operation_id or repeat the exact same subscription payload.'
            : 'Fix the condition or lifetime parameters and retry.',
        }
      }
    }

    if (input.action === 'redeliver') {
      if (!input.delivery_id) {
        return { ok: false as const, code: 'invalid_input', message: 'delivery_id is required for redeliver.' }
      }
      try {
        this.store.requeueDeliveryForRedeliver(input.delivery_id, callerRecord, nowMs)
        await this.dispatcher.deliverOne(input.delivery_id)
        const updated = this.store.getDelivery(input.delivery_id)
        return {
          ok: true as const,
          outcome: 'redelivered' as const,
          delivery: updated ? buildDeliveryInspection(updated) : null,
        }
      } catch (error) {
        return this.mapMutationError(error)
      }
    }

    // pause, resume, cancel
    if (!input.listener_id) {
      return { ok: false as const, code: 'invalid_input', message: `listener_id is required for ${input.action}.` }
    }
    try {
      if (input.action === 'pause') {
        const listener = this.store.pauseListener(input.listener_id, callerRecord, input.reason, nowMs)
        return { ok: true as const, outcome: 'paused' as const, listener }
      }
      if (input.action === 'resume') {
        const res = this.store.resumeListener(input.listener_id, callerRecord, nowMs, id => this.resolveTarget(id))
        let delivery = res.delivery
        if (delivery && (delivery.status === 'pending' || delivery.status === 'retrying')) {
          await this.dispatcher.deliverOne(delivery.delivery_id)
          delivery = this.store.getDelivery(delivery.delivery_id)?.delivery ?? delivery
        }
        return { ok: true as const, outcome: 'resumed' as const, listener: res.listener, delivery }
      }
      const listener = this.store.cancelListener(input.listener_id, callerRecord, input.reason, nowMs)
      return { ok: true as const, outcome: 'cancelled' as const, listener }
    } catch (error) {
      return this.mapMutationError(error)
    }
  }

  private unseenWakeWarning(condition: EventerCondition): string | undefined {
    const published = this.store.publisherTypes()
    const unseen = namedWakeTypes(condition).filter(name =>
      !published.some(type => type.event_type === name || name.startsWith(`${type.event_type}:`))
      && !this.store.lastSeenAt(name))
    if (!unseen.length) return undefined
    return `No event of this type has reached the Eventer yet, so this wake-up may never fire: ${unseen.join(', ')}`
  }

  private mapMutationError(error: unknown) {
    const message = error instanceof Error ? error.message : 'Subscription operation failed'
    const code = error instanceof EventerNotFoundError ? 'not_found'
      : error instanceof EventerAuthorizationError ? 'unauthorized'
        : error instanceof EventerStateTransitionError ? 'invalid_state'
          : 'error'
    return { ok: false as const, outcome: 'refused' as const, code, message }
  }

  async handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    options: { authorizePulls?: (req?: IncomingMessage) => Promise<boolean>; root?: string } = {},
  ): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://local')
    const pathname = url.pathname
    if (![
      '/api/reconciliation/eventer/snapshot',
      '/api/reconciliation/eventer/wait-report',
      '/api/reconciliation/eventer/stream',
      '/api/reconciliation/eventer/history',
    ].includes(pathname)) {
      return false
    }

    const allowlist = currentOriginAllowlist()
    const headers = {
      ...resolveCorsHeaders({ origin: req.headers.origin, allowlist }),
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Tinstar-UI, Last-Event-ID',
      'Cache-Control': 'no-store',
      Vary: 'Tailscale-User-Login, Origin',
    }
    if (!privatePeer(req.socket.remoteAddress) || (req.headers.origin && !allowlist.includes(req.headers.origin))) {
      return fail(res, 'FORBIDDEN', 'Unauthorized private interface', { headers })
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers)
      res.end()
      return true
    }
    if (req.method !== 'GET') {
      return fail(res, 'BAD_REQUEST', 'Read-only endpoint; use GET', { headers, status: 405 })
    }

    let bearerAuthorized = false
    try {
      const installToken = privateCredential(join(options.root ?? this.configRoot, 'mcp-token'))
      bearerAuthorized = Boolean(installToken && secretEquals(String(req.headers.authorization ?? ''), `Bearer ${installToken}`))
    } catch {
      bearerAuthorized = false
    }
    const ownerAuthorized = bearerAuthorized || Boolean(await options.authorizePulls?.(req))
    if (!ownerAuthorized) {
      return fail(res, 'FORBIDDEN', 'Signed-in Tin Star authorization required', { headers, status: 401 })
    }

    const nowMs = this.now()
    if (pathname === '/api/reconciliation/eventer/snapshot') {
      return ok(res, this.store.getSnapshot(nowMs), { headers })
    }

    if (pathname === '/api/reconciliation/eventer/wait-report') {
      return ok(res, this.waitComparisonReport(), { headers })
    }

    if (pathname === '/api/reconciliation/eventer/history') {
      const afterParam = url.searchParams.get('after') ?? undefined
      const limitRaw = url.searchParams.get('limit')
      let limit = 100
      if (limitRaw !== null) {
        const parsedLimit = Number(limitRaw)
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500) {
          return fail(res, 'BAD_REQUEST', 'limit must be an integer between 1 and 500', { headers })
        }
        limit = parsedLimit
      }
      return ok(res, this.store.getHistory({ after: afterParam, limit }, nowMs), { headers })
    }

    // SSE stream: Last-Event-ID header wins over after query parameter.
    const lastEventIdRaw = req.headers['last-event-id']
    const lastEventId = typeof lastEventIdRaw === 'string' && lastEventIdRaw.trim()
      ? lastEventIdRaw.trim()
      : undefined
    const afterCursor = lastEventId ?? url.searchParams.get('after') ?? undefined
    if (!afterCursor) {
      return fail(res, 'BAD_REQUEST', 'after cursor or Last-Event-ID header is required', { headers })
    }

    res.writeHead(200, {
      ...headers,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    res.flushHeaders()

    let cursor = afterCursor
    const sendStored = (initial = false) => {
      if (res.destroyed || res.writableEnded) return
      let batch
      try {
        batch = this.store.getDeltasAfter(cursor)
      } catch {
        res.destroy()
        return
      }
      if (!batch.ok) {
        res.end(`event: resume\ndata: ${JSON.stringify(batch.resume)}\n\n`)
        return
      }
      if (initial && !batch.deltas.length) res.write(': keepalive\n\n')
      for (const delta of batch.deltas) {
        res.write(`event: delta\nid: ${delta.cursor}\ndata: ${JSON.stringify(delta)}\n\n`)
        cursor = delta.cursor
      }
    }
    const unsubscribe = this.store.subscribeDeltas(() => sendStored())
    const poll = setInterval(sendStored, 2_000)
    poll.unref()

    const keepalive = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(': keepalive\n\n')
      }
    }, 15_000)
    keepalive.unref()

    const cleanup = () => {
      clearInterval(poll)
      clearInterval(keepalive)
      unsubscribe()
    }
    res.once('close', cleanup)
    res.once('error', cleanup)
    sendStored(true)
    return true
  }
}
