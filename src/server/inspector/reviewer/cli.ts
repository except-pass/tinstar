import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { reviewPacketSchema, type ReviewPacket } from '../../../shared/reviewPacket'
import {
  detectConflictingComments,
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
  reviewQueueSequentially,
  type ReviewerRunnerOptions,
} from './runner'
import { startInspectorSubscription } from './subscription'
import type {
  InspectorVerdict,
  RawWorkCardRecord,
  ReviewerPacketContext,
  ReviewEpisode,
} from './types'

const execFileAsync = promisify(execFile)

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

function createReadOnlyJiraReader(
  cardsDir: string,
  preloadedByKey: Map<string, RawWorkCardRecord>,
  mcpToolPath: string | null,
): JiraCardReader {
  const siblingCardsDir = join(dirname(cardsDir), 'cards')
  return async cardKey => {
    const preloaded = preloadedByKey.get(cardKey)
    if (preloaded) return preloaded

    const cachedPath = join(siblingCardsDir, `${cardKey}.json`)
    if (existsSync(cachedPath)) {
      return JSON.parse(readFileSync(cachedPath, 'utf8')) as RawWorkCardRecord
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

    const getRes = await execFileAsync(
      mcpToolPath,
      ['get_work', JSON.stringify({ card_id: cardId, details: true, implementation_contract: { offset: 0, limit: 5 } })],
      { timeout: 20_000 },
    )
    const getOuter = JSON.parse(getRes.stdout) as { result?: { content?: Array<{ text?: string }> } }
    return JSON.parse(getOuter.result?.content?.[0]?.text ?? 'null') as RawWorkCardRecord | null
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
        'Usage: tsx src/server/inspector/reviewer/cli.ts --mode <replay|queue|subscription-status> --cards <dir> [--packets <dir>] [--mcp-tool <path>] [--only KEY1,KEY2] [--resume] [--out <file>] [--log <jsonl>] [--model gpt-6.3-astra] [--timeout-ms 300000]',
        'Read-only dry-run Inspector runner. Always invokes a fresh headless model per card; never writes to Jira.',
      ].join('\n') + '\n',
    )
    return
  }

  if (values.mode === 'subscription-status') {
    const sub = startInspectorSubscription({})
    stdout(JSON.stringify(sub, null, 2) + '\n')
    return
  }

  if (!values.cards) {
    throw new Error('--cards <directory-of-get_work-json> is required')
  }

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
  const timeoutMs = Number(values['timeout-ms'])
  const playbook = seedDefaultPlaybook()
  const mcpTool = resolveMcpToolPath(values['mcp-tool'])
  if (mcpTool.notice && values.mode === 'queue') {
    process.stderr.write(`${mcpTool.notice}\n`)
  }
  const jiraReader = createReadOnlyJiraReader(values.cards, preloadedByKey, mcpTool.path)
  const runnerOptions: ReviewerRunnerOptions = {
    model: values.model,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REVIEWER_TIMEOUT_MS,
    independentCheck: async args => {
      const record = preloadedByKey.get(args.packet.card_key)
      return createReadOnlyEvidenceOpener({
        recentComments: record?.comments ?? [],
        jiraReader,
      })(args)
    },
  }

  if (values.mode === 'replay') {
    const episodes: ReviewEpisode[] = records.flatMap(record =>
      reconstructReviewEpisodes(record, { teachingKeys, includeExplicitOwnerDecisions: true }),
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
      await writeFile(values.out.replace(/\.md$/, '.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
    }
    stdout(markdown)
    return
  }

  if (values.mode === 'queue') {
    const packetMap = values.packets ? loadPacketsFromDir(values.packets) : new Map<string, ReviewPacket>()
    const nowIso = new Date().toISOString()
    const priorEntries = values.resume && values.log ? await readLoggedRecommendations(values.log) : []
    const priorVerdictByKey = new Map(priorEntries.map(entry => [entry.card_key, entry.verdict]))

    const contexts: ReviewerPacketContext[] = []
    const resumedVerdicts: InspectorVerdict[] = []
    const failedCards: FailedQueueCardInput[] = []
    const routingExcluded: Array<{ card_key: string; card_title: string; source_url: string; reason: string }> = []
    const cardMetaByKey = new Map<string, { card_title: string; source_url: string }>()
    const commentsByKey = new Map<string, RawWorkCardRecord['comments']>()
    const flaggedByKey = new Map<string, boolean>()
    const latestProofByKey = new Map<string, string | null>()

    for (const record of records) {
      const key = inferCardKey(record)
      const title = record.card.name?.trim() || key
      const url = record.card.url ?? ''
      cardMetaByKey.set(key, { card_title: title, source_url: url })
      commentsByKey.set(key, record.comments ?? [])
      flaggedByKey.set(key, Boolean(record.card.flagged))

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

      const episodes = reconstructReviewEpisodes(record, { teachingKeys, includeOpenEpisode: true })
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

      const packet = packetMap.get(key) ?? buildPacketFromEpisode(openEp)
      latestProofByKey.set(key, openEp.asOfInput.submittedAt ?? packet.assembled_at)

      const existing = priorVerdictByKey.get(key)
      if (existing) {
        resumedVerdicts.push(existing)
        continue
      }

      const lessons = retrievePlaybookLessons(playbook, {
        productScope: openEp.productScope,
        text: `${title} ${openEp.asOfInput.description}`,
        asOf: nowIso,
      })

      contexts.push({
        packet,
        recentComments: record.comments ?? [],
        playbookLessons: lessons,
        sourceAvailability: {
          browserAllowedToday: false,
          externalCheckerAvailable: false,
          labQueueAvailable: false,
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
      })
      const md = formatPrivateReportMarkdown(audit)
      await mkdir(dirname(values.out), { recursive: true })
      await writeFile(values.out, md, 'utf8')
      await writeFile(values.out.replace(/\.md$/, '.json'), JSON.stringify(audit, null, 2) + '\n', 'utf8')
      return md
    }

    const adjustVerdict = (verdict: InspectorVerdict): InspectorVerdict => {
      const comments = commentsByKey.get(verdict.card_key) ?? []
      const flagged = flaggedByKey.get(verdict.card_key) ?? false
      const latestProof = latestProofByKey.get(verdict.card_key) ?? null
      const conflicts = detectConflictingComments(comments, latestProof, flagged)
      return conflicts.length === 0 ? verdict : applyConflictingComments(verdict, comments, latestProof, flagged)
    }

    const seq = await reviewQueueSequentially(contexts, {
      ...runnerOptions,
      onCardComplete: async verdict => {
        const adjusted = adjustVerdict(verdict)
        incrementalVerdicts.push(adjusted)
        if (values.log) {
          const rev = contexts.find(c => c.packet.card_key === adjusted.card_key)?.packet.build.revision ?? 'unknown'
          await logRecommendationBeforeOwnerAction(values.log, adjusted, rev)
        }
        await flushReport()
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
    })

    const markdown = formatPrivateReportMarkdown(audit)
    if (values.out) {
      await mkdir(dirname(values.out), { recursive: true })
      await writeFile(values.out, markdown, 'utf8')
      await writeFile(values.out.replace(/\.md$/, '.json'), JSON.stringify(audit, null, 2) + '\n', 'utf8')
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
