import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { getConfigRoot } from '../src/server/configRoot'
import { loadReconciliationConfig } from '../src/server/reconciliation/config'
import { ReconciliationSources } from '../src/server/reconciliation'
import {
  assemblePacketFromMcpGetWork,
  attachSharedFixLinks,
  buildQueueReport,
  formatQueueReportMarkdown,
  InspectorReader,
  runWithConcurrency,
  type McpGetWorkPayload,
} from '../src/server/inspector'
import type { QueueReport, ReviewPacket } from '../src/shared/reviewPacket'

const execFileAsync = promisify(execFile)

interface SearchWorkRecord {
  card?: {
    id?: string
    url?: string
    last_edited_time?: string
    properties?: Record<string, { value?: unknown }>
    source?: { displayKey?: string; itemId?: string }
  }
}

interface SearchWorkResponse {
  total?: number
  next_offset?: number | null
  records?: SearchWorkRecord[]
}

async function callMcpHelper(helperPath: string, tool: 'search_work' | 'get_work', args: Record<string, unknown>) {
  const { stdout } = await execFileAsync(helperPath, [tool, JSON.stringify(args)], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  })
  const envelope = JSON.parse(stdout) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> }
    error?: { message?: string }
  }
  if (envelope.error) {
    throw new Error(envelope.error.message ?? `MCP error calling ${tool}`)
  }
  const text = envelope.result?.content?.[0]?.text
  if (!text) throw new Error(`Empty MCP response for ${tool}`)
  if (envelope.result?.isError) throw new Error(text)
  return JSON.parse(text) as unknown
}

async function runWithMcpHelper(helperPath: string, concurrency: number): Promise<{
  report: QueueReport
  packets: ReviewPacket[]
  truncatedCommentCards: string[]
}> {
  const targets: Array<{ id: string; key: string; title: string }> = []
  const seenIds = new Set<string>()
  let offset: number | null = 0
  let expected: number | null = null
  let pagingComplete = true
  let pagingReason: string | null = null

  while (offset !== null) {
    try {
      const page = await callMcpHelper(helperPath, 'search_work', {
        statuses: ['Ready for Review'],
        limit: 50,
        offset,
      }) as SearchWorkResponse
      if (typeof page.total === 'number' && expected === null) {
        expected = page.total
      }
      const rows = Array.isArray(page.records) ? page.records : []
      for (const row of rows) {
        const card = row.card
        const id = card?.id
        const key = card?.source?.displayKey ?? id
        const title = String(card?.properties?.Name?.value ?? key ?? '')
        if (typeof id === 'string' && typeof key === 'string' && !seenIds.has(id)) {
          seenIds.add(id)
          targets.push({ id, key, title })
        }
      }
      offset = typeof page.next_offset === 'number' ? page.next_offset : null
      if (offset !== null && rows.length === 0) {
        pagingComplete = false
        pagingReason = `search_work returned empty page at offset ${offset}`
        break
      }
    } catch (error) {
      pagingComplete = false
      pagingReason = error instanceof Error ? error.message : 'search_work paging interrupted'
      break
    }
  }

  const truncatedCommentCards: string[] = []
  const results = await runWithConcurrency(targets, Math.min(4, Math.max(1, concurrency)), async target => {
    try {
      const raw = await callMcpHelper(helperPath, 'get_work', {
        card_id: target.id,
        details: true,
      }) as McpGetWorkPayload
      if (raw.more_comments) {
        truncatedCommentCards.push(raw.card?.key ?? target.key)
      }
      const packet = assemblePacketFromMcpGetWork(raw)
      return { target, packet, error: null as string | null }
    } catch (error) {
      return {
        target,
        packet: undefined,
        error: error instanceof Error ? error.message : 'get_work failed',
      }
    }
  })

  const packets = attachSharedFixLinks(results.flatMap(r => (r.packet ? [r.packet] : [])))
  const byKey = new Map(packets.map(p => [p.card_key, p]))

  const report = buildQueueReport({
    snapshot_id: `snap-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    expected,
    paging_complete: pagingComplete,
    paging_reason: pagingReason,
    entries: results.map(r => ({
      card_key: r.target.key,
      card_title: r.target.title,
      packet: r.packet ? (byKey.get(r.packet.card_key) ?? r.packet) : undefined,
      error: r.error,
    })),
  })

  return { report, packets, truncatedCommentCards }
}

async function runDirect(
  root: string,
  concurrency: number,
  serverUrl?: string,
  tokenFile?: string,
): Promise<{ report: QueueReport; packets: ReviewPacket[]; truncatedCommentCards: string[] }> {
  const sources = new ReconciliationSources(loadReconciliationConfig(root))
  if (!sources.jiraWork) {
    throw new Error('Jira work mode is not configured in this config home')
  }
  const targets: Array<{ id: string; key: string; title: string }> = []
  const seenIds = new Set<string>()
  let offset: number | null = 0
  let expected: number | null = null
  let pagingComplete = true
  let pagingReason: string | null = null

  while (offset !== null) {
    try {
      const search = await sources.searchWork({ statuses: ['Ready for Review'], limit: 100, offset }) as SearchWorkResponse
      if (typeof search.total === 'number' && expected === null) expected = search.total
      const rows = search.records ?? []
      for (const row of rows) {
        const id = row.card?.id
        const key = row.card?.source?.displayKey
        const title = String(row.card?.properties?.Name?.value ?? key ?? '')
        if (id && key && !seenIds.has(id)) {
          seenIds.add(id)
          targets.push({ id, key, title })
        }
      }
      offset = typeof search.next_offset === 'number' ? search.next_offset : null
      if (offset !== null && rows.length === 0) {
        pagingComplete = false
        pagingReason = `searchWork returned empty page at offset ${offset}`
        break
      }
    } catch (error) {
      pagingComplete = false
      pagingReason = error instanceof Error ? error.message : 'searchWork paging interrupted'
      break
    }
  }

  let attachmentsNotReadableReason: string | undefined
  if (serverUrl && targets.length > 0) {
    const token = (await readFile(tokenFile ?? join(root, 'mcp-token'), 'utf8')).trim()
    const probe = await fetch(new URL(`/api/reconciliation/attachments?card_id=${encodeURIComponent(targets[0]!.id)}`, serverUrl), {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (!probe || probe.status === 404 || probe.status === 405) {
      attachmentsNotReadableReason = 'Attachments not readable yet (attachment route not deployed on live server)'
    }
  }

  const reader = new InspectorReader(sources.jiraWork, sources.workflow)
  const { report, packets } = await reader.readQueue(
    targets,
    { expected, paging_complete: pagingComplete, paging_reason: pagingReason },
    {
      snapshot_id: `snap-${new Date().toISOString().replace(/[:.]/g, '-')}`,
      concurrency: Math.min(4, Math.max(1, concurrency)),
      read_attachment_previews: !attachmentsNotReadableReason,
      attachments_not_readable_reason: attachmentsNotReadableReason,
    },
  )
  return { report, packets, truncatedCommentCards: [] }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'mcp-helper': { type: 'string' },
      'config-home': { type: 'string' },
      server: { type: 'string' },
      'token-file': { type: 'string' },
      'out-dir': { type: 'string' },
      concurrency: { type: 'string', default: '4' },
      help: { type: 'boolean' },
    },
  })

  if (values.help) {
    console.log(
      'Usage: npm run --silent inspector:report -- [--mcp-helper PATH] [--config-home DIR] [--out-dir DIR] [--concurrency 1..4]\n' +
      'One-time read-only review packet report over every card currently in Ready for Review. Never modifies cards.',
    )
    return
  }

  const concurrency = Math.max(1, Math.min(4, Number(values.concurrency) || 4))
  const result = values['mcp-helper']
    ? await runWithMcpHelper(values['mcp-helper'], concurrency)
    : await runDirect(values['config-home'] ?? getConfigRoot(), concurrency, values.server, values['token-file'])

  const markdown = formatQueueReportMarkdown(result.report)

  if (values['out-dir']) {
    const outDir = values['out-dir']
    const packetsDir = join(outDir, 'packets')
    await mkdir(packetsDir, { recursive: true })
    await writeFile(join(outDir, 'report.md'), markdown, 'utf8')
    await writeFile(join(outDir, 'report.json'), `${JSON.stringify(result.report, null, 2)}\n`, 'utf8')
    for (const packet of result.packets) {
      await writeFile(join(packetsDir, `${packet.card_key}.json`), `${JSON.stringify(packet, null, 2)}\n`, 'utf8')
    }
  }

  console.log(JSON.stringify({
    snapshot_id: result.report.snapshot_id,
    coverage: result.report.coverage,
    counts: result.report.counts,
    packets_written: result.packets.length,
    truncated_comment_cards: result.truncatedCommentCards,
  }, null, 2))
}

main().catch(error => {
  console.error(`Inspector review report failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
