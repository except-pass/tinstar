import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { reviewPacketSchema, type ReviewPacket } from '../../../shared/reviewPacket'
import {
  detectConflictingComments,
  inferCardKey,
  reconstructReviewEpisodes,
} from './history'
import { retrievePlaybookLessons, seedDefaultPlaybook } from './playbook'
import {
  applyConflictingComments,
  buildQueueAuditReport,
  formatPrivateReportMarkdown,
  logRecommendationBeforeOwnerAction,
  type FailedQueueCardInput,
} from './recommendations'
import {
  buildBlindPacketFromEpisode,
  formatReplayReportMarkdown,
  runBlindReplay,
} from './replay'
import {
  DEFAULT_REVIEWER_MODEL,
  reviewQueueSequentially,
  type ReviewerRunnerOptions,
} from './runner'
import { startInspectorSubscription } from './subscription'
import type { RawWorkCardRecord, ReviewerPacketContext, ReviewEpisode } from './types'

function loadCardFiles(dirPath: string): RawWorkCardRecord[] {
  const files = readdirSync(dirPath).filter(name => name.endsWith('.json')).sort()
  const records: RawWorkCardRecord[] = []
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(join(dirPath, file), 'utf8')) as RawWorkCardRecord
    if (parsed && typeof parsed === 'object' && parsed.card) {
      records.push(parsed)
    }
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
      codex: { type: 'boolean', default: false },
      'teaching-keys': { type: 'string', default: '' },
      'date-cutoff': { type: 'string' },
      'snapshot-id': { type: 'string', default: `snap-${Date.now()}` },
      help: { type: 'boolean', default: false },
    },
  })

  if (values.help) {
    stdout(
      [
        'Usage: tsx src/server/inspector/reviewer/cli.ts --mode <replay|queue|subscription-status> --cards <dir> [--packets <dir>] [--out <file>] [--log <jsonl>] [--model gpt-6.3-astra] [--codex]',
        'Read-only dry-run Inspector runner. Never writes to Jira, never sends messages, never transitions cards.',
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

  const records = loadCardFiles(values.cards)
  const teachingKeys = new Set(
    (values['teaching-keys'] ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  )
  const playbook = seedDefaultPlaybook()
  const runnerOptions: ReviewerRunnerOptions = {
    model: values.model,
    ...(values.codex ? { command: 'codex' } : {}),
  }

  if (values.mode === 'replay') {
    const episodes: ReviewEpisode[] = records.flatMap(record =>
      reconstructReviewEpisodes(record, { teachingKeys, includeExplicitOwnerDecisions: true }),
    )
    const report = await runBlindReplay(episodes, {
      playbook,
      teachingKeys,
      dateCutoff: values['date-cutoff'] ?? null,
      runnerOptions,
    })
    const teachingSummaries = episodes
      .filter(ep => ep.isTeachingCase)
      .map(ep => ({
        cardKey: ep.cardKey,
        category: ep.groundTruth?.interpretation ?? (ep.excluded ? 'routing_exclusion' : 'teaching'),
        lesson: ep.groundTruth?.reason ?? ep.exclusionReason ?? ep.cardTitle,
      }))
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
    const contexts: ReviewerPacketContext[] = []
    const failedCards: FailedQueueCardInput[] = []
    const routingExcluded: Array<{ card_key: string; card_title: string; source_url: string; reason: string }> = []
    const cardMetaByKey = new Map<string, { card_title: string; source_url: string }>()
    const commentsByKey = new Map<string, RawWorkCardRecord['comments']>()
    const flaggedByKey = new Map<string, boolean>()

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

      const packet = packetMap.get(key) ?? buildBlindPacketFromEpisode(openEp)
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

    const seq = await reviewQueueSequentially(contexts, runnerOptions)
    for (const failed of seq.failedCards) {
      failedCards.push({
        card_key: failed.card_key,
        card_title: cardMetaByKey.get(failed.card_key)?.card_title ?? failed.card_key,
        source_url: cardMetaByKey.get(failed.card_key)?.source_url ?? '',
        read_status: 'failed',
        error: failed.error,
      })
    }
    const adjustedVerdicts = seq.verdicts.map(verdict => {
      const comments = commentsByKey.get(verdict.card_key) ?? []
      const flagged = flaggedByKey.get(verdict.card_key) ?? false
      const ctxPacket = contexts.find(c => c.packet.card_key === verdict.card_key)?.packet
      const latestProof = ctxPacket?.evidence.map(e => e.captured_at).sort().at(-1) ?? ctxPacket?.assembled_at ?? null
      const conflicts = detectConflictingComments(comments, latestProof, flagged)
      if (conflicts.length === 0) return verdict
      return applyConflictingComments(verdict, comments, latestProof, flagged)
    })

    if (values.log) {
      await mkdir(dirname(values.log), { recursive: true })
      for (const verdict of adjustedVerdicts) {
        const rev = contexts.find(c => c.packet.card_key === verdict.card_key)?.packet.build.revision ?? 'unknown'
        await logRecommendationBeforeOwnerAction(values.log, verdict, rev)
      }
    }

    const quotaNotReviewed = seq.notReviewed.map(cardKey => ({
      card_key: cardKey,
      card_title: cardMetaByKey.get(cardKey)?.card_title ?? cardKey,
      source_url: cardMetaByKey.get(cardKey)?.source_url ?? '',
      reason: seq.quotaReason ?? 'Stopped on quota refusal',
    }))

    const audit = buildQueueAuditReport({
      snapshotId: values['snapshot-id']!,
      takenAt: nowIso,
      verdicts: adjustedVerdicts,
      cardMetaByKey,
      failedCards,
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
