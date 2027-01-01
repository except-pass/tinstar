import type { ReconciliationSources } from '../reconciliation'
import type { CardListResult } from './source'

export async function listLiveReviewCards(sources: ReconciliationSources): Promise<CardListResult> {
  const targets: CardListResult['targets'] = []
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
        if (!key || (sources.jiraWork && !sources.jiraWork.owns(card.id))) {
          gaps.add(`Cannot read ${key ?? card.id} through configured Jira project`)
          continue
        }
        targets.push({ id: card.id, key, lastEdited: card.source.last_edited_time, title: String(card.source.properties.Name?.value ?? key) })
      }
      if (search.next_offset === null || search.next_offset >= search.total) break
      if (!search.records.length || search.next_offset <= offset) {
        gaps.add(`Card paging interrupted at offset ${offset}`)
        break
      }
      offset = search.next_offset
    } catch {
      gaps.add('Queue search failed')
      break
    }
  }

  if (sources.jiraWork?.reviewMetadata && targets.length) {
    const metadata = await sources.jiraWork.reviewMetadata(targets.map(target => target.id)).catch(() => null)
    for (const target of targets) target.queueMeta = metadata?.get(target.id)
  }
  return {
    targets,
    expected,
    complete: gaps.size === 0,
    reason: gaps.size ? [...gaps].join('; ') : null,
  }
}
