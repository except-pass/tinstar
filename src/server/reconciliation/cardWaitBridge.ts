import { isDeepStrictEqual } from 'node:util'
import { ownerDestination } from '../../../event-publisher/ownerRouting.js'
import { authority } from '../../coordinator/tswStatusEvents'
import { typedWaitEntry, waitEntries } from '../../shared/waitingForPolicy'
import type { CardWaitAdapter } from '../eventer/types'
import type { FleetSource, TswTendConfig } from './config'
import type { JiraWork, TendIssue } from './jiraWork'
import {
  compileHoldPhrases,
  evaluateDependentHold,
  hasInstructionsAndSuccessCriteria,
  isNeverQueueCard,
  matchHoldPhrase,
} from './tswTend'

export interface TendHoldPolicy {
  fields?: { flagged?: string }
  transitions?: { resolveWait?: { id?: string; name?: string } }
  neverQueue?: readonly string[]
  holdOwners?: readonly string[]
  holdPhrases?: readonly string[]
}

export interface JiraCardWaitBridgeOptions {
  jiraWork: JiraWork
  getTendPolicy?: () => TendHoldPolicy | Pick<TswTendConfig, 'fields' | 'transitions' | 'neverQueue' | 'holdOwners' | 'holdPhrases'> | undefined
  ownerRouting?: { owners: Record<string, string | null> }
  fleet?: readonly FleetSource[]
  mateLabels?: readonly string[]
  callerGrantIds?: readonly { callerId: string; mate?: string; home?: string }[]
}

function normalizeOwnerKey(value: string): string {
  return value.trim().toLowerCase()
}

export function createJiraCardWaitAdapter(options: JiraCardWaitBridgeOptions): CardWaitAdapter {
  const { jiraWork, getTendPolicy, ownerRouting, fleet = [], mateLabels = [], callerGrantIds = [] } = options

  const knownMateTokens = new Set<string>()
  for (const label of mateLabels) knownMateTokens.add(normalizeOwnerKey(label))
  for (const g of callerGrantIds) {
    knownMateTokens.add(normalizeOwnerKey(g.callerId))
    if (g.mate) knownMateTokens.add(normalizeOwnerKey(g.mate))
  }

  return {
    isOwnerAnotherHome(cardOwner, caller) {
      if (!cardOwner || !cardOwner.trim()) return false
      const ownerTrimmed = cardOwner.trim()
      const ownerNorm = normalizeOwnerKey(ownerTrimmed)
      const callerKeys = new Set(
        [caller.id, caller.mate].filter((v): v is string => Boolean(v && v.trim())).map(normalizeOwnerKey),
      )

      if (ownerRouting) {
        const mapped = ownerDestination(ownerRouting.owners, ownerTrimmed)
        if (typeof mapped === 'string') {
          return !callerKeys.has(normalizeOwnerKey(mapped))
        }
      }

      let matchingHome = false
      for (const source of fleet) {
        const label = source.label?.trim()
        if (!label) continue
        if (normalizeOwnerKey(authority(label).owner) === ownerNorm) {
          if (caller.home && source.home !== caller.home) return true
          if (!caller.home && !callerKeys.has(ownerNorm)) return true
          matchingHome = true
        }
      }

      if (matchingHome || callerKeys.has(ownerNorm)) return false
      if (knownMateTokens.has(ownerNorm)) return true
      if (caller.kind === 'mate') return true
      return false
    },

    readPreWaitCard(cardId, expectedBlocker, expectedNextCheckIn) {
      return jiraWork.readPreWaitSnapshot(cardId, expectedBlocker, expectedNextCheckIn)
    },

    writeConditionalBlockWait(params) {
      return jiraWork.writeConditionalBlockWait(params)
    },

    readBackCardWait(cardId, expectedBlocker, expectedNextCheckIn, pending) {
      return jiraWork.readBackCardWait(cardId, expectedBlocker, expectedNextCheckIn, pending)
    },

    async recheckCardWait(params) {
      const policy = getTendPolicy?.()
      const flaggedField = policy?.fields?.flagged
      const res = await jiraWork.readCardWaitForRecheck(params.card_id, flaggedField)
      if (res.status !== 'ok') return res

      const { issue, waitGeneration } = res
      const actor = 'eventer-resolve-wait'

      if (params.resolve_stage === 'resolving' && issue.status === 'Queued' && params.resolve_operation_id) {
        const weResolved = await jiraWork.writeDispatched(actor, `${params.resolve_operation_id}:res`).catch(() => false)
        if (weResolved) {
          return {
            status: 'matched',
            card_key: issue.key,
            owner: issue.owner,
            wait_generation: waitGeneration ?? params.wait_generation,
            inward_blocks_open: false,
            has_second_wait: false,
            snapshot: { issue, waitGeneration },
          }
        }
      }

      if (issue.status !== 'Waiting For') {
        return { status: 'mismatch', reason: `Card ${issue.key} moved to ${issue.status}; wait ended` }
      }
      if (issue.owner !== params.expected_owner) {
        return {
          status: 'mismatch',
          reason: `Card ${issue.key} owner changed from ${params.expected_owner ?? 'none'} to ${issue.owner ?? 'none'}`,
        }
      }

      const resumingClear = Boolean(
        params.resolve_stage === 'resolving' &&
        !issue.externalPresent &&
        params.resolve_operation_id &&
        await jiraWork.writeDispatched(actor, `${params.resolve_operation_id}:clr`).catch(() => false),
      )

      if (!resumingClear) {
        if (params.wait_generation && waitGeneration !== params.wait_generation) {
          return {
            status: 'mismatch',
            reason: `Card ${issue.key} wait generation changed (${params.wait_generation} -> ${waitGeneration ?? 'none'})`,
          }
        }
        if (params.expected_blocker && !isDeepStrictEqual(issue.externalBlocker, params.expected_blocker)) {
          return { status: 'mismatch', reason: `Card ${issue.key} external blocker changed` }
        }
      }

      const inwardBlocks = issue.links.filter(
        link => link.direction === 'inward' && link.type_id === jiraWork.blocksLinkTypeId,
      )
      const inwardBlocksOpen = inwardBlocks.some(link => link.target_status !== 'Done')
      const proseWaitCount = waitEntries(
        issue.externalBlocker.unblocks_when,
        { type: issue.externalBlocker.type ?? '', id: issue.externalBlocker.target },
      ).filter(entry => typedWaitEntry(entry) !== null).length

      return {
        status: 'matched',
        card_key: issue.key,
        owner: issue.owner,
        wait_generation: waitGeneration ?? params.wait_generation,
        inward_blocks_open: inwardBlocksOpen,
        has_second_wait: inwardBlocksOpen || proseWaitCount > 1,
        snapshot: { issue, waitGeneration },
      }
    },

    async resolveCardWait(params) {
      const { issue } = params.snapshot as { issue: TendIssue; waitGeneration: string | undefined }
      const policy = getTendPolicy?.()
      const actor = 'eventer-resolve-wait'
      const opBase = `ev-res:${params.delivery_id}`

      if (issue.status === 'Queued' && await jiraWork.writeDispatched(actor, `${opBase}:res`).catch(() => false)) {
        return {
          status: 'resolved',
          receipt_id: `jira:${issue.key}:${opBase}`,
          summary: `Resolved wait on ${issue.key} to Queued`,
        }
      }

      if (policy?.neverQueue?.length && isNeverQueueCard(issue, policy.neverQueue)) {
        return { status: 'held', reason: `Card ${issue.key} is marked never-Queue` }
      }

      const compiledPhrases = compileHoldPhrases(policy?.holdPhrases ?? [])
      const syncHold = evaluateDependentHold(
        issue,
        undefined,
        undefined,
        { holdOwners: [...(policy?.holdOwners ?? [])] },
        compiledPhrases,
        jiraWork.epicIssueTypeId,
      )
      if (syncHold) {
        return { status: 'held', reason: syncHold }
      }

      if (policy?.fields?.flagged && issue.flagged === null) {
        return { status: 'held', reason: 'Cannot read the Jira Flag field to check for a hold' }
      }

      if (compiledPhrases.length > 0) {
        let comments: (string | undefined)[]
        try {
          comments = await jiraWork.readTendComments(issue.issueId)
        } catch (error) {
          return {
            status: 'unavailable',
            reason: error instanceof Error ? error.message : 'Unable to read Jira comments for hold check',
          }
        }
        if (!comments.every(c => c !== undefined)) {
          return { status: 'held', reason: 'Cannot check restricted Jira comments for hold phrases' }
        }
        for (const comment of comments) {
          const phrase = matchHoldPhrase(comment!, compiledPhrases)
          if (phrase) {
            return { status: 'held', reason: `Hold phrase "${phrase}" found in comment` }
          }
        }
      }

      if (issue.unsupportedReason) {
        return { status: 'held', reason: issue.unsupportedReason }
      }
      if (!issue.owner) {
        return { status: 'held', reason: `Card ${issue.key} has no Owner for Queued` }
      }
      if (!hasInstructionsAndSuccessCriteria(issue.instructionText)) {
        return { status: 'held', reason: `Card ${issue.key} lacks clear instructions or success criteria for Queued` }
      }
      if (issue.decisionSummary.error || issue.decisionSummary.open.length > 0) {
        return { status: 'held', reason: `Card ${issue.key} has open or unreadable Decision Questions` }
      }

      if (params.has_other_active_eventer_waits) {
        return {
          status: 'kept_waiting',
          receipt_id: `jira:${issue.key}:${opBase}:kept`,
          summary: `Wait matched on ${issue.key}; card remains in Waiting For because another active wait exists`,
        }
      }

      const inwardBlocks = issue.links.filter(
        link => link.direction === 'inward' && link.type_id === jiraWork.blocksLinkTypeId,
      )
      const openBlocks = inwardBlocks.filter(link => link.target_status !== 'Done')
      if (openBlocks.length > 0) {
        if (issue.externalPresent) {
          const clr = await jiraWork.clearWaitForTend(params.card_id, `${opBase}:clr`, { clearBlocker: true }, actor)
          if (clr.outcome !== 'saved') {
            if (clr.code === 'invalid-work') {
              return { status: 'held', reason: clr.message ?? 'Unable to clear resolved Event wait' }
            }
            return { status: 'unavailable', reason: clr.message ?? 'Unable to clear resolved Event wait' }
          }
        }
        return {
          status: 'kept_waiting',
          receipt_id: `jira:${issue.key}:${opBase}:kept`,
          summary: `Cleared resolved wait on ${issue.key}; card remains in Waiting For due to blocking link(s): ${openBlocks.map(b => b.target_key).join(', ')}`,
        }
      }

      const proseWaitCount = waitEntries(
        issue.externalBlocker.unblocks_when,
        { type: issue.externalBlocker.type ?? '', id: issue.externalBlocker.target },
      ).filter(entry => typedWaitEntry(entry) !== null).length
      if (proseWaitCount > 1) {
        return {
          status: 'kept_waiting',
          receipt_id: `jira:${issue.key}:${opBase}:kept`,
          summary: `Wait matched on ${issue.key}; card remains in Waiting For because a second wait entry remains`,
        }
      }

      const preferred = policy?.transitions?.resolveWait ?? { name: 'Resolve Wait' }
      let offered: boolean
      try {
        offered = await jiraWork.offersResolveWait(params.card_id, preferred)
      } catch (error) {
        return {
          status: 'unavailable',
          reason: error instanceof Error ? error.message : 'Unable to check Resolve Wait transition permissions',
        }
      }
      if (!offered) {
        return { status: 'held', reason: 'Resolve Wait to Queued is unavailable or not permitted. Wait fields were left intact.' }
      }

      if (issue.externalPresent) {
        const clr = await jiraWork.clearWaitForTend(params.card_id, `${opBase}:clr`, { clearBlocker: true }, actor)
        if (clr.outcome !== 'saved') {
          if (clr.code === 'invalid-work') {
            return { status: 'held', reason: clr.message ?? 'Could not clear external wait fields' }
          }
          return { status: 'unavailable', reason: clr.message ?? 'Could not clear external wait fields' }
        }
      }

      const evidence = `Eventer wait satisfied (${params.match_event_id ?? 'match'}): ${params.condition_summary}`.slice(0, 1000)
      const moved = await jiraWork.transition(
        {
          card_id: params.card_id,
          operation_id: `${opBase}:res`,
          verb: 'Resolve Wait',
          to: 'Queued',
          evidence,
        },
        actor,
        undefined,
        false,
        undefined,
        preferred,
        { suppressWaitChangeHook: true },
      )
      if (moved.outcome !== 'saved') {
        if (moved.code === 'invalid-work' || moved.code === 'owner-only') {
          return {
            status: 'held',
            reason: 'message' in moved && typeof moved.message === 'string' ? moved.message : 'Resolve Wait rejected',
          }
        }
        return {
          status: 'unavailable',
          reason: 'message' in moved && typeof moved.message === 'string' ? moved.message : 'Resolve Wait unconfirmed',
        }
      }

      return {
        status: 'resolved',
        receipt_id: `jira:${issue.key}:${opBase}`,
        summary: `Resolved wait on ${issue.key} to Queued`,
      }
    },
  }
}
