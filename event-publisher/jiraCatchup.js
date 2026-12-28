import { jiraRestBase, nativeId, prepareJiraDelivery, readBounded, routingProjector, scopedIssue, searchJiraJql } from './jira.js'
import { retryJournalBusy } from './journal.js'

const minute = 60_000
export const jiraCatchupInterval = 300
export const jiraCatchupReadLimit = 80
const pageSize = 25
const decoder = new TextDecoder('utf-8', { fatal: true })

async function readPage({ config, token, reads }, issue, kind, start, count) {
  // Version 2 returns the same plain comment text used by webhook audit lines.
  const base = jiraRestBase(config, kind === 'comment' ? 2 : 3)
  const url = new URL(`${base}/issue/${issue.id}/${kind}`)
  url.searchParams.set('startAt', start)
  url.searchParams.set('maxResults', count)
  if (kind === 'comment') url.searchParams.set('orderBy', '-created')
  const response = await reads.request(url.href, {
    method: 'GET', redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}`,
      'Accept-Language': 'en', 'X-Force-Accept-Language': 'true' },
    signal: reads.signal ? AbortSignal.any([reads.signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new Error('Jira history unavailable')
  }
  const bytes = await readBounded(response)
  // A batch of individually valid comments can exceed the response ceiling.
  if (!bytes && count > 1) {
    const smaller = Math.floor(count / 2)
    return readPage({ config, token, reads }, issue, kind, kind === 'comment' ? start : start + count - smaller, smaller)
  }
  const page = bytes && JSON.parse(decoder.decode(bytes))
  const rows = kind === 'comment' ? page?.comments : page?.values
  if (!Array.isArray(rows) || page.startAt !== start || !Number.isSafeInteger(page.total) ||
      page.total < 0 || (start + rows.length > page.total && (kind !== 'comment' || rows.length)) ||
      (!rows.length && start < page.total)) {
    throw new Error('Incomplete Jira history')
  }
  return { rows, total: page.total, start }
}

// Both streams run newest first. Advance offsets only when the consumer has
// finished the entry, so even a routing lookup can use the last read in a pass.
function entry(kind, row) {
  const timestamp = Date.parse(row?.created)
  if (!Number.isFinite(timestamp)) throw new Error('Missing Jira timestamp')
  return { kind, row, timestamp }
}

async function* commentsSince(pass, issue, cursor) {
  let overlap = cursor.start > 0
  while (cursor.start !== null) {
    const offset = overlap ? cursor.start - 1 : cursor.start ?? 0
    const { rows, total, start } = await readPage(pass, issue, 'comment', offset, pageSize)
    if (overlap && total && (!cursor.lastComment || nativeId(rows[0]?.id) !== cursor.lastComment)) {
      cursor.start = 0
      overlap = false
      continue
    }
    for (const row of overlap ? rows.slice(1) : rows) {
      const comment = entry('comment', row)
      if (comment.timestamp < pass.since) {
        cursor.start = null
        return
      }
      yield comment
      cursor.lastComment = nativeId(row.id)
      cursor.start = (cursor.start ?? 0) + 1
    }
    overlap = false
    if (start + rows.length >= total) cursor.start = null
  }
}

async function* changesSince(pass, issue, cursor) {
  // Jira serves changes oldest first. A one-row probe locates the tail.
  let probe
  if (cursor.end === undefined) {
    probe = await readPage(pass, issue, 'changelog', 0, 1)
    const { owner, blockerType, blockerTarget, blockerCondition } = pass.config.fields
    const { fields } = issue
    cursor.fields = {}
    for (const id of ['status', owner, blockerType, blockerTarget, blockerCondition]) {
      if (!Object.hasOwn(fields, id)) continue
      const value = fields[id]
      if (value === null) cursor.fields[id] = null
      else if (id === 'status') cursor.fields[id] = { name: pass.redact(value.name) }
      else if (id === owner || id === blockerType) cursor.fields[id] = { value: pass.redact(value.value) }
      else cursor.fields[id] = pass.redact(value)
    }
    cursor.end = probe.total
  }
  while (cursor.end > 0) {
    const offset = Math.max(0, cursor.end - pageSize)
    const { rows, start } = probe?.rows.length === cursor.end ? probe :
      await readPage(pass, issue, 'changelog', offset, cursor.end - offset)
    probe = undefined
    if (start + rows.length !== cursor.end) throw new Error('Incomplete Jira changelog page')
    for (const row of rows.reverse()) {
      const change = entry('changelog', row)
      if (change.timestamp < pass.since) {
        cursor.end = 0
        return
      }
      yield change
      cursor.end--
    }
  }
}

async function recover({ config, token, secret, journal, retryBusy, reads, now, log }, issue, { kind, row, timestamp }) {
  const id = nativeId(row.id)
  if (!id || (kind === 'changelog' && !Array.isArray(row.items))) throw new Error('Incomplete Jira entry')
  const body = {
    issue, timestamp, user: row.author,
    // A complete history row with no metadata needs no further lookup.
    [kind]: kind === 'changelog' ? { historyMetadata: null, ...row } : row,
    webhookEvent: kind === 'comment' ? 'comment_created' : 'jira:issue_updated',
  }
  // Spaces are outside the accepted HTTP delivery identifier alphabet.
  const delivery = `catchup ${kind}:${issue.id}:${id}`
  const notice = await prepareJiraDelivery(config, token, issue, body, delivery, new Date(now()).toISOString(), secret, reads)
  if (!notice) return
  for (const event of notice.events) {
    event.observation = { ...event.observation, method: 'catch-up', read_method: 'jira-rest', coverage: 'project-history' }
    event.evidence.source_reference.interface = 'Jira Cloud REST API'
    event.evidence.confidence_basis = 'authenticated Jira read'
  }
  if (await retryBusy(() => journal.recordJiraDelivery(config.source.source_id, delivery, notice))) {
    for (const event of notice.events) log(`Jira catch-up ${issue.key} ${event.event_type} ${id}`)
  }
}

// A later reassignment or transition must not redirect an earlier notice.
// Keep only the projected routing fields needed to resume within this issue.
function rewind({ config: { fields }, redact }, cursor, row) {
  for (const item of row.items) {
    const id = item.fieldId ?? (item.fieldtype !== 'custom' && item.field)
    const before = item.fromString
    if (before !== null && typeof before !== 'string') continue
    if (id === 'status') cursor.fields.status = { name: redact(before) }
    else if (id === fields.owner || id === fields.blockerType) cursor.fields[id] = before === null ? null : { value: redact(before) }
    else if (id === fields.blockerTarget || id === fields.blockerCondition) cursor.fields[id] = redact(before)
  }
}

async function scanIssue(pass, issue, scan) {
  if (scan.cursor?.id !== issue.id) scan.cursor = { id: issue.id }
  const { cursor } = scan
  const comments = commentsSince(pass, issue, cursor)
  const changes = changesSince(pass, issue, cursor)
  let comment = (await comments.next()).value
  let change = (await changes.next()).value
  while (comment || change) {
    const next = !change || (comment && comment.timestamp >= change.timestamp) ? comment : change
    if (next.timestamp <= scan.until) {
      await recover(pass, { ...issue, fields: cursor.fields }, next)
    }
    if (next === change) {
      rewind(pass, cursor, change.row)
      change = (await changes.next()).value
    } else {
      comment = (await comments.next()).value
    }
  }
  scan.after = issue.id
  delete scan.cursor
}

async function compare(pass, scan) {
  const { config, token, reads, started, since } = pass
  // Relative minutes avoid account timezone assumptions. Never put an
  // upper bound on updated: another edit can move a ticket past the window.
  const minutes = Math.ceil((started - since) / minute) + 1
  const after = scan.after ? ` AND id > ${scan.after}` : ''
  const issues = searchJiraJql(config, token, {
    ...reads, errorContext: 'Jira catch-up search',
    jql: `project = ${config.source.project_id} AND updated >= "-${minutes}m"${after} ORDER BY id ASC`,
    fields: ['project', 'status', config.fields.owner, config.fields.blockerType,
      config.fields.blockerTarget, config.fields.blockerCondition],
  })
  for await (const candidate of issues) {
    // REST self links may use the authenticated Cloud gateway instead of
    // the site origin. Only accept the precise resource on this cloud.
    const gateway = `${jiraRestBase(config)}/issue/${candidate.id}`
    const issue = scopedIssue(config, candidate.self === gateway ? { ...candidate, self: undefined } : candidate)
    if (!issue) throw new Error('Unexpected Jira issue')
    await scanIssue(pass, issue, scan)
  }
}

export function jiraCatchupObserver(config, token, secret, { request = fetch, now = Date.now, log = console.error } = {}) {
  const sourceId = config.source.source_id
  const redact = routingProjector(secret, token)
  let journalUnavailable = false
  return async (journal, signal) => {
    // Retry each journal operation in place, keeping already fetched pages
    // and the prepared delivery intact while another writer has the lock.
    const retryBusy = fn => retryJournalBusy(fn, { signal, tracker: journal.busyTracker })
    const started = now()
    let remaining = jiraCatchupReadLimit
    let exhausted = false
    let status
    const reads = {
      signal,
      hasDelivery: native => retryBusy(() => journal.hasJiraDelivery(sourceId, null, native)),
      async request(url, options) {
        if (!remaining) {
          exhausted = true
          throw new Error('Pass complete')
        }
        remaining--
        const response = await request(url, options)
        if (response.status !== 200) status = response.status
        return response
      },
    }
    try {
      const state = await retryBusy(() => journal.jiraCatchupState(sourceId, started - config.catchupLookbackMinutes * minute))
      const since = Math.max(state.floor, state.through - 5 * minute)
      // Keep the cutoff fixed across passes: edits to completed issues belong to the next scan.
      const scan = state.resume ?? { until: started - 2 * minute }
      if (scan.until < state.through) return true
      try {
        await compare({ config, token, secret, redact, journal, retryBusy, reads, started, since, now, log }, scan)
      } catch {
        if (signal?.aborted) return false
        if (!exhausted) {
          if (await retryBusy(() => journal.markJiraCatchupFailure(state))) {
            log(`Jira catch-up failed${status ? ` (HTTP ${status})` : ''}, retrying from the last comparison`)
          }
          return false
        }
      }
      await retryBusy(() => journal.saveJiraCatchup(state, exhausted ? state.through : scan.until, exhausted ? scan : null))
      journalUnavailable = false
      return true
    } catch {
      if (!signal?.aborted && !journalUnavailable) log('Jira catch-up journal unavailable, retrying')
      journalUnavailable = true
      return false
    }
  }
}
