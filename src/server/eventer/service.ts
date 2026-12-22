import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  EVENTER_CONTRACT_SCHEMA,
  eventerFamilies,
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
import { privatePeer } from '../reconciliation/mcp'
import { secretEquals } from '../reconciliation/sessions'
import { startEventerRuntime, syncFromLocalJournal } from './broker'
import { boardObservationToSync } from './boardCards'
import type { Observation } from '../reconciliation/observation'
import type { JiraRemoval } from '../reconciliation/jiraWork'
import type { WorkData } from '../reconciliation/workReader'
import { EventerDeliveryDispatcher, type DeliveryDispatcherOptions, type InboxBrokerHandle } from './delivery'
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
import type { ResolvedTargetBinding } from './types'

export interface EventerServiceOptions {
  configRoot?: string
  now?: () => number
  dispatcherOptions?: DeliveryDispatcherOptions
  tickIntervalMs?: number
}

const builtinFamilyCatalog = [
  {
    family: 'jira',
    event_types: ['ticket.created', 'ticket.status.changed', 'ticket.owner.changed', 'ticket.blockerCondition.changed', 'ticket.dependency.changed', 'ticket.actor.waiting', 'ticket.tend.wake'],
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
  private readonly targetsById = new Map<string, ResolvedTargetBinding>()
  private inboxBroker?: InboxBrokerHandle
  private stopRuntime?: () => void

  constructor(readonly config: EventerConfig, options: EventerServiceOptions = {}) {
    this.configRoot = options.configRoot ?? getConfigRoot()
    this.now = options.now ?? Date.now
    this.tickIntervalMs = options.tickIntervalMs ?? 1_000
    this.store = new EventerStore({
      dbPath: config.dbPath,
      configRoot: this.configRoot,
      maxEvents: config.retention.maxEvents,
      maxDeltas: config.retention.maxDeltas,
      maxAgeMs: config.retention.maxAgeMs,
      processedRetentionMs: config.retention.processedRetentionMs,
      closedWatchRetentionMs: config.retention.closedWatchRetentionMs,
      now: this.now,
    })
    for (const t of config.targets) {
      const bound = toRecipientTarget(t)
      this.targetsById.set(bound.recipient.target_id, bound)
      this.store.upsertTarget(bound.recipient)
    }
    this.dispatcher = new EventerDeliveryDispatcher(this.store, {
      maxAttempts: config.delivery.maxAttempts,
      initialBackoffMs: config.delivery.initialBackoffMs,
      maxBackoffMs: config.delivery.maxBackoffMs,
      timeoutMs: config.delivery.timeoutMs,
      now: this.now,
      getInboxBroker: () => this.inboxBroker,
      targetResolver: id => this.resolveTarget(id),
      ...options.dispatcherOptions,
    })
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
      targetResolver: id => this.resolveTarget(id),
      onInboxBroker: handle => { this.inboxBroker = handle },
    })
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
        .map(f => ({
          family: f.family,
          event_types: [...new Set([...f.event_types, ...(observedTypesByFamily.get(f.family) ?? [])])],
          fields: [...new Set([...f.fields, ...(observedFieldsByFamily.get(f.family) ?? [])])],
        }))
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
          disabled: [{ kind: 'resolve_wait', reason: 'Card wait binding is deferred to a later change' }],
        },
        targets: snapshot.targets,
        current_states: snapshot.current_states.filter(s => !input.family || s.family === input.family),
        sources,
        coverage_status: snapshot.coverage.status,
        note: 'Self-service publish, scheduled observers, and the full external source catalog are deferred to a follow-up PR.',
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
        const reason = 'Claiming a Jira card wait is not enabled yet; card wait binding belongs to a later task.'
        return {
          ok: false as const,
          outcome: 'refused' as const,
          status: 'failed_to_arm' as const,
          code: 'card_binding_disabled',
          status_reason: reason,
          message: reason,
          what_to_do: 'Omit card_binding or wait for card-wait binding support.',
        }
      }
      if (input.watch_action.kind === 'resolve_wait') {
        const reason = 'resolve_wait action is not enabled yet; card wait binding belongs to a later task.'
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
    const sendStored = () => {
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
      for (const delta of batch.deltas) {
        res.write(`event: delta\nid: ${delta.cursor}\ndata: ${JSON.stringify(delta)}\n\n`)
        cursor = delta.cursor
      }
    }
    const unsubscribe = this.store.subscribeDeltas(sendStored)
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
    sendStored()
    return true
  }
}
