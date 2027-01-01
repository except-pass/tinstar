import type { ReviewQueueMeta } from '../../shared/tinsnipsApi'

interface Parent {
  id?: string
  fields?: { summary?: string; issuetype?: { id?: string; name?: string } }
}
interface Row {
  id: string
  fields: {
    project?: { id: string }
    status?: { name: string }
    parent?: Parent
    priority?: { name: string }
    created?: string
  }
  changelog?: { total: number; histories: { created: string; items: { field: string; toString: string }[] }[] }
}

function parent(row: Row, kind: string, epicType?: string) {
  const { id, fields } = row.fields.parent ?? {}
  if (!id || !/^\d+$/.test(id) || !fields?.summary) return
  if (fields.issuetype?.name === kind || (epicType && fields.issuetype?.id === epicType)) {
    return { id, name: fields.summary }
  }
}

function reviewStart(row: Row) {
  const history = row.changelog
  if (!history?.histories || row.fields.status?.name !== 'Ready for Review') return
  // Jira includes the most recent history. An older interval must never replace a newer return.
  const changes = history.histories.flatMap(entry => entry.items
    .filter(item => item.field === 'status').map(item => ({ at: entry.created, status: item.toString })))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  if (!changes.length && history.total === history.histories.length) return row.fields.created
  return changes[0]?.status === 'Ready for Review' ? changes[0].at : undefined
}

export async function reviewQueueMetadata(ids: string[], project: string, epicType: string | undefined,
  search: (body: object) => Promise<{ issues: Row[]; nextPageToken?: string }>) {
  const result = new Map<string, ReviewQueueMeta>()
  async function rows(keys: string[], history: boolean) {
    const found: Row[] = []
    for (let offset = 0; offset < keys.length; offset += 100) {
      const batch = keys.slice(offset, offset + 100)
      const seen = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await search({
          jql: 'project = ' + project + ' AND id IN (' + batch.join(',') + ')',
          fields: history ? ['project', 'parent', 'priority', 'created', 'status'] : ['project', 'parent'],
          ...(history ? { expand: 'changelog' } : {}), maxResults: 100,
          ...(cursor ? { nextPageToken: cursor } : {}),
        })
        for (const row of page.issues) {
          if (row.fields?.project?.id === project && batch.includes(row.id)) found.push(row)
        }
        cursor = page.nextPageToken
        if (cursor && seen.has(cursor)) break
        if (cursor) seen.add(cursor)
      } while (cursor)
    }
    return found
  }
  const epics = new Set<string>()
  for (const row of await rows(ids, true)) {
    const epic = parent(row, 'Epic', epicType)
    if (epic) epics.add(epic.id)
    result.set(row.id, { epic, initiative: parent(row, 'Initiative'), created: row.fields.created,
      priority: row.fields.priority?.name, ready: reviewStart(row) })
  }
  // A failed parent lookup still leaves the card, its direct parent and all four sort choices.
  const initiatives = new Map((await rows([...epics], false).catch(() => []))
    .map(row => [row.id, parent(row, 'Initiative')]))
  for (const meta of result.values()) if (meta.epic) meta.initiative = initiatives.get(meta.epic.id)
  return result
}
