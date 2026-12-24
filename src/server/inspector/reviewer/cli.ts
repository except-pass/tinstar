import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { reviewPacketSchema, type ReviewPacket } from '../../../shared/reviewPacket'
import {
  cardProjects,
  extractRecordedOwnerDecisions,
  inferCardKey,
  reconstructReviewEpisodes,
} from './history'
import { createReadOnlyEvidenceOpener, type JiraCardReader } from './opener'
import { retrievePlaybookLessons, seedDefaultPlaybook } from './playbook'
import {
  applyConflictingComments,
  buildQueueAuditReport,
  formatPrivateReportMarkdown,
  logRecommendationBeforeOwnerAction,
  readLoggedRecommendations,
  type FailedQueueCardInput,
} from './recommendations'
import {
  buildPacketFromEpisode,
  formatReplayReportMarkdown,
  runBlindReplay,
} from './replay'
import {
  DEFAULT_REVIEWER_MODEL,
  DEFAULT_REVIEWER_TIMEOUT_MS,
  QuotaRefusalError,
  latestAvailableProofTime,
  reviewQueueSequentially,
  type ReviewerRunnerOptions,
} from './runner'
import type {
  InspectorVerdict,
  RawWorkCardRecord,
  ReviewerPacketContext,
  ReviewEpisode,
  UnavailableSourceNotice,
} from './types'
import { buildOwnerNoteCardInput, writeOwnerNote, type WriteOwnerNoteOptions } from './ownerNote'

const execFileAsync = promisify(execFile)
const MAX_CONTRACT_PAGES = 200
const CONTRACT_PAGE_LIMIT = 10

export function resolveMcpToolPath(cliFlag: string | undefined, env: NodeJS.ProcessEnv = process.env): {
  path: string | null
  notice: string | null
} {
  const configured = (cliFlag?.trim() || env.TINSTAR_INSPECTOR_MCP_TOOL?.trim()) ?? ''
  if (!configured) {
    return {
      path: null,
      notice: 'Card-reading tool not configured; set --mcp-tool <path> or TINSTAR_INSPECTOR_MCP_TOOL to enable linked Jira card reads.',
    }
  }
  if (!existsSync(configured)) {
    return {
      path: null,
      notice: `Configured card-reading tool not found at "${configured}"; set --mcp-tool <path> or TINSTAR_INSPECTOR_MCP_TOOL to a readable tool executable.`,
    }
  }
  return { path: configured, notice: null }
}

export function resolveServerUrl(cliFlag: string | undefined, env: NodeJS.ProcessEnv = process.env): {
  url: string | null
  notice: string | null
} {
  const configured = (cliFlag?.trim() || env.TINSTAR_INSPECTOR_SERVER?.trim()) ?? ''
  if (!configured) {
    return {
      url: null,
      notice: 'Picture attachment reading is off: attachment server not configured; set --server <url> or TINSTAR_INSPECTOR_SERVER to enable attached picture inspection.',
    }
  }
  return { url: configured.replace(/\/+$/, ''), notice: null }
}

async function callMcpGetWork(
  mcpToolPath: string,
  payload: Record<string, unknown>,
): Promise<RawWorkCardRecord | null> {
  const getRes = await execFileAsync(
    mcpToolPath,
    ['get_work', JSON.stringify(payload)],
    { timeout: 20_000 },
  )
  const getOuter = JSON.parse(getRes.stdout) as { result?: { content?: Array<{ text?: string }> } }
  return JSON.parse(getOuter.result?.content?.[0]?.text ?? 'null') as RawWorkCardRecord | null
}

export async function readFullCardWithContract(
  mcpToolPath: string,
  cardId: string,
  details = true,
): Promise<RawWorkCardRecord | null> {
  const first = await callMcpGetWork(mcpToolPath, {
    card_id: cardId,
    details,
    implementation_contract: { offset: 0, limit: CONTRACT_PAGE_LIMIT },
  })
  if (!first) return null

  return completeContract(mcpToolPath, cardId, first)
}

async function completeContract(mcpToolPath: string, cardId: string, first: RawWorkCardRecord) {
  const firstContract = first.implementation_contract
  if (typeof firstContract?.next_offset !== 'number') {
    return first
  }

  const chunksByIndex = new Map<number, { index?: number; text: string }>()
  for (const [i, chunk] of (firstContract.chunks ?? []).entries()) {
    const idx = typeof chunk.index === 'number' ? chunk.index : i
    chunksByIndex.set(idx, { ...chunk, index: idx })
  }

  let nextOffset: number | null | undefined = firstContract.next_offset
  const revision = firstContract.manifest?.version
  for (let page = 1; page < MAX_CONTRACT_PAGES && typeof nextOffset === 'number'; page++) {
    const nextRecord: RawWorkCardRecord | null = await callMcpGetWork(mcpToolPath, {
      card_id: cardId,
      details: false,
      implementation_contract: {
        offset: nextOffset,
        limit: CONTRACT_PAGE_LIMIT,
        ...(revision ? { revision } : {}),
      },
    }).catch(() => null)
    const nextContract: RawWorkCardRecord['implementation_contract'] = nextRecord?.implementation_contract
    if (!nextContract || nextContract.outcome !== 'available') break
    const pageChunks = nextContract.chunks ?? []
    if (pageChunks.length === 0) break
    for (const [i, chunk] of pageChunks.entries()) {
      const idx = typeof chunk.index === 'number' ? chunk.index : nextOffset + i
      chunksByIndex.set(idx, { ...chunk, index: idx })
    }
    const followingOffset: number | null | undefined = nextContract.next_offset
    if (followingOffset === nextOffset) break
    nextOffset = followingOffset
  }

  const mergedChunks = [...chunksByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, chunk]) => chunk)

  return {
    ...first,
    implementation_contract: {
      ...firstContract,
      chunks: mergedChunks,
      next_offset: nextOffset ?? null,
    },
  }
}

async function loadExportedContract(record: RawWorkCardRecord, mcpToolPath: string | null) {
  if (!mcpToolPath || !record.card.id) return
  if (record.implementation_contract) {
    if (typeof record.implementation_contract.next_offset === 'number') {
      const full = await completeContract(mcpToolPath, record.card.id, record)
      record.implementation_contract = full.implementation_contract
    }
    return
  }
  const full = await readFullCardWithContract(mcpToolPath, record.card.id, false)
  if (full?.implementation_contract?.outcome === 'available') {
    record.implementation_contract = full.implementation_contract
  }
}

function createReadOnlyJiraReader(
  cardsDir: string,
  preloadedByKey: Map<string, RawWorkCardRecord>,
  mcpToolPath: string | null,
): JiraCardReader {
  const siblingCardsDir = join(dirname(cardsDir), 'cards')
  return async cardKey => {
    const cachedPath = join(siblingCardsDir, `${cardKey}.json`)
    const cached = preloadedByKey.get(cardKey) ?? (existsSync(cachedPath)
      ? JSON.parse(readFileSync(cachedPath, 'utf8')) as RawWorkCardRecord
      : null)
    if (cached) {
      await loadExportedContract(cached, mcpToolPath).catch(() => undefined)
      return cached
    }

    if (!mcpToolPath) return null
    const searchRes = await execFileAsync(
      mcpToolPath,
      ['search_work', JSON.stringify({ history: true, query: cardKey, limit: 5 })],
      { timeout: 20_000 },
    )
    const searchOuter = JSON.parse(searchRes.stdout) as { result?: { content?: Array<{ text?: string }> } }
    const searchInner = JSON.parse(searchOuter.result?.content?.[0]?.text ?? '{}') as {
      records?: Array<{ card?: { id?: string; source?: { source?: { displayKey?: string } } } }>
    }
    const matched = searchInner.records?.find(r => r.card?.source?.source?.displayKey === cardKey)
    const cardId = matched?.card?.id
    if (!cardId) return null

    return readFullCardWithContract(mcpToolPath, cardId, true)
  }
}

function loadCardFiles(dirPath: string, onlyKeys?: ReadonlySet<string>): RawWorkCardRecord[] {
  const files = readdirSync(dirPath).filter(name => name.endsWith('.json')).sort()
  const records: RawWorkCardRecord[] = []
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(join(dirPath, file), 'utf8')) as RawWorkCardRecord
    if (!parsed || typeof parsed !== 'object' || !parsed.card) continue
    const key = inferCardKey(parsed)
    if (onlyKeys && !onlyKeys.has(key)) continue
    records.push(parsed)
  }
  if (onlyKeys) {
    const order = [...onlyKeys]
    records.sort((a, b) => order.indexOf(inferCardKey(a)) - order.indexOf(inferCardKey(b)))
  }
  return records
}

function loadPacketsFromDir(dirPath: string): Map<string, ReviewPacket> {
  const map = new Map<string, ReviewPacket>()
  let files: string[]
  try {
    files = readdirSync(dirPath).filter(name => name.endsWith('.json')).sort()
  } catch {
    return map
  }
  for (const file of files) {
    const raw = JSON.parse(readFileSync(join(dirPath, file), 'utf8')) as unknown
    const parsed = reviewPacketSchema.safeParse(raw)
    if (parsed.success) {
      map.set(parsed.data.card_key, parsed.data)
    }
  }
  return map
}

export async function runInspectorCli(
  args: string[],
  stdout: (text: string) => void = text => process.stdout.write(text),
  noteOptions: WriteOwnerNoteOptions = {},
): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      mode: { type: 'string', default: 'queue' },
      cards: { type: 'string' },
      packets: { type: 'string' },
      out: { type: 'string' },
      log: { type: 'string' },
      model: { type: 'string', default: DEFAULT_REVIEWER_MODEL },
      'timeout-ms': { type: 'string', default: String(DEFAULT_REVIEWER_TIMEOUT_MS) },
      'mcp-tool': { type: 'string', default: '' },
      server: { type: 'string', default: '' },
      only: { type: 'string', default: '' },
      resume: { type: 'boolean', default: false },
      'teaching-keys': { type: 'string', default: '' },
      'date-cutoff': { type: 'string' },
      'snapshot-id': { type: 'string', default: `snap-${Date.now()}` },
      help: { type: 'boolean', default: false },
    },
  })

  if (values.help) {
    stdout(
      [
        'Usage: tsx src/server/inspector/reviewer/cli.ts --mode <replay|queue> --cards <dir> [--packets <dir>] [--mcp-tool <path>] [--server <url>] [--only KEY1,KEY2] [--resume] [--out <file>] [--log <jsonl>] [--model gpt-6.3-astra] [--timeout-ms 300000]',
        'Read-only dry-run Inspector runner. Always invokes a fresh headless model per card; never writes to Jira.',
      ].join('\n') + '\n',
    )
    return
  }

  if (!values.cards) {
    throw new Error('--cards <directory-of-get_work-json> is required')
  }

  const jsonPath = values.out?.endsWith('.md') ? values.out.slice(0, -3) + '.json' : `${values.out}.json`
  const onlyKeys = values.only
    ? new Set(values.only.split(',').map(s => s.trim()).filter(Boolean))
    : undefined
  const allRecords = loadCardFiles(values.cards)
  const preloadedByKey = new Map(allRecords.map(r => [inferCardKey(r), r]))
  const records = loadCardFiles(values.cards, onlyKeys)
  const teachingKeys = new Set(
    (values['teaching-keys'] ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  )
  const allowedProjects = cardProjects([...teachingKeys, ...(values.mode === 'replay' ? records.map(inferCardKey) : [])])
  const timeoutMs = Number(values['timeout-ms'])
  const playbook = seedDefaultPlaybook()
  const mcpTool = resolveMcpToolPath(values['mcp-tool'])
  const serverUrl = resolveServerUrl(values.server)
  if (mcpTool.notice && values.mode === 'queue') {
    process.stderr.write(`${mcpTool.notice}\n`)
  }
  if (serverUrl.notice && values.mode === 'queue') {
    process.stderr.write(`${serverUrl.notice}\n`)
  }
  const jiraReader = createReadOnlyJiraReader(values.cards, preloadedByKey, mcpTool.path)
  const runnerOptions: ReviewerRunnerOptions = {
    model: values.model,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REVIEWER_TIMEOUT_MS,
    independentCheck: createReadOnlyEvidenceOpener({
      jiraReader,
      allowedProjects,
      serverUrl: serverUrl.url,
      serverToken: process.env.TINSTAR_INSPECTOR_SERVER_TOKEN ?? process.env.TINSTAR_MCP_TOKEN ?? null,
    }),
  }

  if (values.mode === 'replay') {
    const episodes: ReviewEpisode[] = records.flatMap(record =>
      reconstructReviewEpisodes(record, { teachingKeys, allowedProjects, includeExplicitOwnerDecisions: true }),
    )
    const teachingSummaries = episodes
      .filter(ep => ep.isTeachingCase)
      .map(ep => ({
        cardKey: ep.cardKey,
        category: ep.groundTruth?.interpretation ?? (ep.excluded ? 'routing_exclusion' : 'teaching'),
        lesson: ep.groundTruth?.reason ?? ep.exclusionReason ?? ep.cardTitle,
      }))

    let priorResults: import('./types').BlindReplayCaseResult[] = []
    if (values.resume && values.log && existsSync(values.log)) {
      priorResults = readFileSync(values.log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as import('./types').BlindReplayCaseResult)
    } else if (values.log) {
      await mkdir(dirname(values.log), { recursive: true })
    }

    // Blind replay must use strictly as-of pre-decision inputs with zero live post-decision reads.
    const replayRunnerOptions: ReviewerRunnerOptions = {
      model: runnerOptions.model,
      timeoutMs: runnerOptions.timeoutMs,
    }

    const report = await runBlindReplay(episodes, {
      playbook,
      teachingKeys,
      dateCutoff: values['date-cutoff'] ?? null,
      runnerOptions: replayRunnerOptions,
      priorResults,
      onEpisodeComplete: async row => {
        if (values.log) {
          await appendFile(values.log, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 })
        }
      },
    })

    const markdown = formatReplayReportMarkdown(report, teachingSummaries)
    if (values.out) {
      await mkdir(dirname(values.out), { recursive: true })
      await writeFile(values.out, markdown, 'utf8')
      await writeFile(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
    }
    stdout(markdown)
    return
  }

  if (values.mode === 'queue') {
    const packetMap = values.packets ? loadPacketsFromDir(values.packets) : new Map<string, ReviewPacket>()
    const nowIso = new Date().toISOString()
    const priorEntries = values.resume && values.log ? await readLoggedRecommendations(values.log) : []
    const priorByKey = new Map(priorEntries.map(entry => [entry.card_key, entry]))
    const inputsByKey = new Map<string, { revision: string; requirementsHash?: string }>()
    const recordsByKey = new Map(records.map(record => [inferCardKey(record), record]))
    const noteTimeoutMs = Number(values['timeout-ms'])
    const attachOwnerNote = async (verdict: InspectorVerdict): Promise<InspectorVerdict> => {
      if (verdict.owner_note) return verdict
      const record = recordsByKey.get(verdict.card_key)
      if (!record) return verdict
      try {
        const noted = await writeOwnerNote(verdict, record, {
          ...noteOptions,
          model: values.model,
          timeoutMs: Number.isFinite(noteTimeoutMs) && noteTimeoutMs > 0 ? noteTimeoutMs : DEFAULT_REVIEWER_TIMEOUT_MS,
        })
        if (!noted.note) {
          process.stderr.write(`Owner note for ${verdict.card_key} was not written\n`)
        }
        return noted.verdict
      } catch (error) {
        if (error instanceof QuotaRefusalError) throw error
        process.stderr.write(`Owner note for ${verdict.card_key} was not written: ${error instanceof Error ? error.message : String(error)}\n`)
        return verdict
      }
    }

    const contexts: ReviewerPacketContext[] = []
    const resumedVerdicts: InspectorVerdict[] = []
    const failedCards: FailedQueueCardInput[] = []
    const routingExcluded: Array<{ card_key: string; card_title: string; source_url: string; reason: string }> = []
    const cardMetaByKey = new Map<string, { card_title: string; source_url: string }>()
    const queueAdditionalUnavailable: UnavailableSourceNotice[] = serverUrl.notice
      ? [{
          source: 'attachments',
          reason: serverUrl.notice,
          blocked_action: 'read-only picture attachment inspection',
        }]
      : []
    let resumeQuotaReason: string | null = null
    let resumeQuotaFrom = records.length
    for (let recordIndex = 0; recordIndex < records.length; recordIndex++) {
      const record = records[recordIndex]!
      const key = inferCardKey(record)
      const title = record.card.name?.trim() || key
      const url = record.card.url ?? ''
      cardMetaByKey.set(key, { card_title: title, source_url: url })

      if (record.outcome === 'unavailable') {
        failedCards.push({
          card_key: key,
          card_title: title,
          source_url: url,
          read_status: 'failed',
          error: record.message ?? 'Card read unavailable',
        })
        continue
      }

      try {
        await loadExportedContract(record, mcpTool.path)
      } catch (error) {
        queueAdditionalUnavailable.push({
          source: `contract:${key}`,
          reason: error instanceof Error ? error.message : String(error),
          blocked_action: 'read-only implementation contract inspection',
        })
      }

      const episodes = reconstructReviewEpisodes(record, { teachingKeys, allowedProjects, includeOpenEpisode: true })
      const openEp = episodes.at(-1)
      if (!openEp) {
        failedCards.push({
          card_key: key,
          card_title: title,
          source_url: url,
          read_status: 'incomplete',
          error: 'Could not reconstruct open review episode',
        })
        continue
      }

      if (openEp.excluded) {
        routingExcluded.push({
          card_key: key,
          card_title: title,
          source_url: url,
          reason: openEp.exclusionReason ?? 'Excluded non-review card',
        })
        continue
      }

      const supplied = packetMap.get(key)
      const packet = supplied ?? buildPacketFromEpisode(openEp)
      const { submittedAt, priorComments, buildRevision, contractText, contractIncomplete, verificationPlan } = openEp.asOfInput
      const { revision } = packet.build
      const noteInput = buildOwnerNoteCardInput(record, { contractText })
      const requirementsHash = (supplied || (buildRevision?.trim() && submittedAt))
        && !/^(?:unknown|unidentified|asof-\d{4}-\d{2}-\d{2})$/i.test(revision)
        && !contractIncomplete && !record.more_comments
        && typeof record.card.description === 'string'
        ? createHash('sha256').update(JSON.stringify([
            packet.card_title, title, record.card.description, packet.plan, packet.design_context, verificationPlan, contractText,
            extractRecordedOwnerDecisions(priorComments), record.card.owner, priorComments,
            buildRevision, submittedAt,
            noteInput.comments, noteInput.contractOrDecisionQuestions, record.comments ?? [],
          ])).digest('hex')
        : undefined
      inputsByKey.set(key, { revision, requirementsHash })
      const existing = priorByKey.get(key)
      if (existing && requirementsHash && existing.requirements_hash === requirementsHash
        && existing.build_revision === revision && existing.review_cycle_id === packet.review_cycle_id
        && existing.verdict?.review_cycle_id === packet.review_cycle_id && existing.verdict.card_key === key
        && existing.verdict.recommendation.action !== 'accept'
        && !packet.owner_choice && !packet.evidence_requests.some(request => request.state !== 'answered')) {
        const resumed = applyConflictingComments(
          existing.verdict, priorComments, latestAvailableProofTime(packet, submittedAt), record.card.flagged,
        )
        try {
          resumedVerdicts.push(await attachOwnerNote(resumed))
        } catch (error) {
          if (error instanceof QuotaRefusalError) {
            resumedVerdicts.push(resumed)
            resumeQuotaReason = error.message
            resumeQuotaFrom = recordIndex + 1
            break
          }
          throw error
        }
        continue
      }

      const lessons = retrievePlaybookLessons(playbook, {
        productScope: openEp.productScope,
        text: `${title} ${openEp.asOfInput.description}`,
        asOf: nowIso,
      })

      contexts.push({
        packet,
        cardId: record.card.id,
        cardOwner: record.card.owner ?? null,
        cardLinks: record.card.links,
        cardDescription: openEp.asOfInput.description,
        cardUrl: openEp.sourceUrl,
        contractIncomplete: openEp.asOfInput.contractIncomplete,
        contractText: openEp.asOfInput.contractText,
        submittedAt,
        flagged: record.card.flagged,
        recentComments: priorComments,
        commentsComplete: openEp.asOfInput.commentsComplete
          && (packet as ReviewPacket & { coverage_notes?: { comments_complete?: boolean } }).coverage_notes?.comments_complete !== false,
        playbookLessons: lessons,
        sourceAvailability: {
          browserAllowedToday: false,
          externalCheckerAvailable: false,
          labQueueAvailable: false,
          attachmentsServerAvailable: Boolean(serverUrl.url),
        },
      })
    }

    if (values.log) {
      await mkdir(dirname(values.log), { recursive: true })
    }

    const incrementalVerdicts: InspectorVerdict[] = [...resumedVerdicts]
    const incrementalFailed: FailedQueueCardInput[] = [...failedCards]

    const flushReport = async (quotaNotReviewed: Array<{ card_key: string; card_title: string; source_url: string; reason: string }> = []) => {
      if (!values.out) return
      const audit = buildQueueAuditReport({
        snapshotId: values['snapshot-id']!,
        takenAt: nowIso,
        verdicts: incrementalVerdicts,
        cardMetaByKey,
        failedCards: incrementalFailed,
        routingExcluded,
        quotaNotReviewed,
        additionalUnavailableSources: queueAdditionalUnavailable,
      })
      const md = formatPrivateReportMarkdown(audit)
      await mkdir(dirname(values.out), { recursive: true })
      await writeFile(values.out, md, 'utf8')
      await writeFile(jsonPath, JSON.stringify(audit, null, 2) + '\n', 'utf8')
      return md
    }

    const seq = resumeQuotaReason
      ? {
          verdicts: [],
          failedCards: [],
          stoppedOnQuota: true,
          quotaReason: resumeQuotaReason,
          notReviewed: [
            ...contexts.map(context => context.packet.card_key),
            ...records.slice(resumeQuotaFrom).map(record => inferCardKey(record)),
          ],
        }
      : await reviewQueueSequentially(contexts, {
      ...runnerOptions,
      onCardComplete: async verdict => {
        try {
          const noted = await attachOwnerNote(verdict)
          incrementalVerdicts.push(noted)
          if (values.log) {
            const inputs = inputsByKey.get(noted.card_key)!
            await logRecommendationBeforeOwnerAction(values.log, noted, inputs.revision, null, inputs.requirementsHash)
          }
          await flushReport()
        } catch (error) {
          if (error instanceof QuotaRefusalError) {
            incrementalVerdicts.push(verdict)
            if (values.log) {
              const inputs = inputsByKey.get(verdict.card_key)!
              await logRecommendationBeforeOwnerAction(values.log, verdict, inputs.revision, null, inputs.requirementsHash)
            }
            await flushReport()
          }
          throw error
        }
      },
      onCardFailed: async failed => {
        incrementalFailed.push({
          card_key: failed.card_key,
          card_title: cardMetaByKey.get(failed.card_key)?.card_title ?? failed.card_key,
          source_url: cardMetaByKey.get(failed.card_key)?.source_url ?? '',
          read_status: 'incomplete',
          error: failed.error,
        })
        await flushReport()
      },
    })

    const quotaNotReviewed = seq.notReviewed.map(cardKey => ({
      card_key: cardKey,
      card_title: cardMetaByKey.get(cardKey)?.card_title ?? cardKey,
      source_url: cardMetaByKey.get(cardKey)?.source_url ?? '',
      reason: seq.quotaReason ?? 'Stopped on quota refusal',
    }))

    const audit = buildQueueAuditReport({
      snapshotId: values['snapshot-id']!,
      takenAt: nowIso,
      verdicts: incrementalVerdicts,
      cardMetaByKey,
      failedCards: incrementalFailed,
      routingExcluded,
      quotaNotReviewed,
      additionalUnavailableSources: queueAdditionalUnavailable,
    })

    const markdown = formatPrivateReportMarkdown(audit)
    if (values.out) {
      await mkdir(dirname(values.out), { recursive: true })
      await writeFile(values.out, markdown, 'utf8')
      await writeFile(jsonPath, JSON.stringify(audit, null, 2) + '\n', 'utf8')
    }
    stdout(markdown)
    return
  }

  throw new Error(`Unsupported --mode "${values.mode}"`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runInspectorCli(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
