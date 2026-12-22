import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { getConfigRoot } from '../src/server/configRoot'
import { loadReconciliationConfig } from '../src/server/reconciliation/config'
import { ReconciliationSources } from '../src/server/reconciliation'
import { formatQueueReportMarkdown, InspectorReader } from '../src/server/inspector'
import { jiraWorkReadback } from '../src/server/reconciliation/workReadback'

async function runDirect(root: string, concurrency: number) {
  const sources = new ReconciliationSources(loadReconciliationConfig(root))
  if (!sources.jiraWork) {
    throw new Error('Jira work mode is not configured in this config home')
  }
  const targets: Array<{ id: string; key: string; title: string }> = []
  const seenIds = new Set<string>()
  let offset = 0
  let expected: number | null = null
  const gaps = new Set<string>()

  for (;;) {
    try {
      const search = await sources.searchWork({ statuses: ['Ready for Review'], limit: 100, offset })
      expected ??= search.total
      const board = search.coverage.intentions
      if (board.status !== 'fresh' || board.coverage !== 'complete') {
        gaps.add(`Board search ${board.status}, coverage ${board.coverage}`)
      }
      for (const source of board.sources ?? []) {
        if (source.status !== 'fresh' || source.coverage !== 'complete' || source.hasMore) {
          gaps.add(`${source.source} search ${source.status}, coverage ${source.coverage}${source.hasMore ? ', more cards available' : ''}`)
        }
      }
      for (const { card } of search.records) {
        if (seenIds.has(card.id)) continue
        seenIds.add(card.id)
        const key = card.source.source?.displayKey
        if (!key || !sources.jiraWork.owns(card.id)) {
          gaps.add(`Cannot read ${key ?? card.id} through configured Jira project`)
          continue
        }
        targets.push({ id: card.id, key, title: String(card.source.properties.Name?.value ?? key) })
      }
      if (search.next_offset === null || search.next_offset >= search.total) break
      if (!search.records.length || search.next_offset <= offset) {
        gaps.add(`Card paging interrupted at offset ${offset}`)
        break
      }
      offset = search.next_offset
    } catch (error) {
      gaps.add(error instanceof Error ? error.message : 'searchWork paging interrupted')
      break
    }
  }

  const reader = new InspectorReader(sources.jiraWork, sources.workflow)
  const { report, packets } = await reader.readQueue(
    targets,
    { expected, paging_complete: !gaps.size, paging_reason: [...gaps].join('; ') },
    {
      snapshot_id: `snap-${new Date().toISOString().replace(/[:.]/g, '-')}`,
      concurrency: Math.min(4, Math.max(1, concurrency)),
      read_attachment_previews: true,
    },
  )
  return { report, packets }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'config-home': { type: 'string' },
      'out-dir': { type: 'string' },
      concurrency: { type: 'string', default: '4' },
      help: { type: 'boolean' },
    },
  })

  if (values.help) {
    console.log(
      'Usage: npm run --silent inspector:report -- [--config-home DIR] [--out-dir DIR] [--concurrency 1..4]\n' +
      'One-time read-only review packet report over every card currently in Ready for Review. Never modifies cards.',
    )
    return
  }

  const concurrency = Math.max(1, Math.min(4, Number(values.concurrency) || 4))
  const result = await runDirect(values['config-home'] ?? getConfigRoot(), concurrency)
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
    packets_written: values['out-dir'] ? result.packets.length : 0,
  }, null, 2))
}

main().catch(error => {
  console.error(`Inspector review report failed: ${jiraWorkReadback(error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
