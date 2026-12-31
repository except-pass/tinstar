// Only send decisions and display lines to listeners. Keep the evidence in the publisher.
function strings(values) {
  return Array.isArray(values) && values.every(value => typeof value === 'string' && value.trim())
}

export function recipientNames(settings, route, now) {
  if (!(Date.parse(settings?.until) > now) || !strings(settings.alwaysAtOnce) ||
      !strings(settings.atOncePhrases ?? []) || !settings.signingAccountId ||
      !settings.recipients || !Object.hasOwn(settings.recipients, route)) return
  const names = settings.recipients[route]
  if (strings(names) && names.length) return names
}

function signedCaller(text) {
  const lines = text.trim().split(/\r?\n/)
  const footer = /^Recorded via Tin Star \(([^()]+)\)$/.exec(lines.at(-1))
  const header = /^(?!>)[^\n]+ via Tin Star \(([^()]+)\)(?: \[Jira attachment \d+\])?$/.exec(lines[0])
  if (footer && header && footer[1] !== header[1]) return
  const caller = footer?.[1] ?? header?.[1]
  if (!caller) return
  return { caller, prose: lines.slice(header ? 1 : 0, footer ? -1 : undefined).join('\n') }
}

export const decisionDestinations = new Set(['Queued', 'In Progress', 'Ready for Review', 'Waiting for Prod Release', 'Verify in Prod'])

function asksForSomething(prose, names) {
  const text = prose.replace(/\b(?:[a-z]+:\/\/|www\.)[^\s<>"']+/gi, ' ')
  if (/[\p{L}\p{N}_]\?(?=$|[\s"'“”‘’()[\]{}])/u.test(text) || /(?<![\p{L}\p{N}_])please(?![\p{L}\p{N}_])/iu.test(text)) return true
  return names.some(name => {
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, 'u').test(text)
  })
}

export function classifyNotice(settings, route, event, now) {
  const names = recipientNames(settings, route, now)
  if (!names) return { rule: 'disabled' }
  const ref = event?.evidence?.source_reference
  const type = event?.event_type
  const { before, after } = event?.change ?? {}
  const comment = type === 'ticket.comment.created'
  let caller = event?.jiraCaller
  let prose
  if (comment) {
    if (!settings.signingAccountId || ref?.comment_author_id !== settings.signingAccountId ||
        ref.comment_visibility_restricted || typeof after !== 'string' ||
        event.observation?.projection_omissions?.length || after.endsWith('…')) return { rule: 'unknown' }
    const signature = signedCaller(after)
    caller = signature?.caller
    prose = signature?.prose
  }
  if (!caller || typeof caller !== 'string') return { rule: 'unknown' }
  if (settings.alwaysAtOnce.some(pattern => pattern.endsWith('*')
    ? caller.startsWith(pattern.slice(0, -1)) : caller === pattern)) return { rule: 'priority' }
  const agents = Object.values(settings.recipients).filter(group => Array.isArray(group) && group.includes(caller))
  if (agents.length !== 1) return { rule: 'unknown' }
  if (names.includes(caller)) return { rule: 'self' }
  if (type === 'ticket.actor.waiting') return { rule: 'actor' }
  if (type === 'ticket.created' || type === 'ticket.owner.changed') return { rule: 'assignment' }
  if (type === 'ticket.decision.answered' ||
      (type === 'ticket.status.changed' && before === 'Decision' && decisionDestinations.has(after))) return { rule: 'decision' }
  const dependency = type === 'ticket.dependency.changed'
  if (dependency && after === 'Done') return { rule: 'unblocked' }
  if (comment) {
    if (/^Answer Decision\b/.test(after.trimStart())) return { rule: 'decision' }
    const text = after.toLowerCase()
    if (asksForSomething(prose, names)) return { rule: 'request' }
    if (settings.atOncePhrases?.some(word => text.includes(word.toLowerCase()))) return { rule: 'phrase' }
  } else if (!dependency && !/^ticket\.(status|summary|description|decisions|blockerType|blockerTarget|blockerCondition)\.changed$/.test(type)) {
    return { rule: 'other' }
  }
  const status = type === 'ticket.status.changed' || dependency
  if (status && (typeof before !== 'string' || typeof after !== 'string' || !before || !after)) return { rule: 'unknown' }
  const card = ref?.issue_key
  const time = event.occurred_at ?? event.observed_at
  if (!card || !event.source?.site || !time || (dependency && !ref.dependency_issue_key)) return { rule: 'unknown' }
  const subject = dependency ? ref.dependency_issue_key + ' ' : ''
  const change = comment ? 'comment' : status ? subject + before + ' → ' + after : type.split('.')[1] + ' changed'
  const line = [card, change, caller, time].join(' · ').replace(/[\r\n]+/g, ' ')
  const url = event.source.site + '/browse/' + card
  // A single oversized change still has its original immediate delivery path.
  if (line.length + url.length > 3940) return { rule: 'oversize' }
  return { rule: 'held', notice: { card, line, url } }
}

export function factCardNotice(settings, event, now) {
  if (event.source.provider !== 'jira' || !event.event_type.startsWith('ticket.') || !(Date.parse(settings?.until) > now)) return
  const rules = Object.create(null)
  let notice
  for (const route of Object.keys(settings.recipients ?? {})) {
    const result = classifyNotice(settings, route, event, now)
    if (result.rule === 'self' || result.rule === 'held') rules[route] = result.rule
    if (result.notice) notice = result.notice
  }
  if (Object.keys(rules).length) return { rules, ...(notice ? { notice } : {}) }
}

export const noticeSchema = `
  CREATE TABLE IF NOT EXISTS card_notices (
    id TEXT PRIMARY KEY, destination TEXT NOT NULL, route TEXT NOT NULL,
    due INTEGER NOT NULL, notice TEXT NOT NULL, batch TEXT, body TEXT
  );
  CREATE INDEX IF NOT EXISTS card_notice_due ON card_notices(destination, due);
`

export function holdNotice(db, id, destination, route, notice, now) {
  const quarterHour = 15 * 60 * 1000
  const due = (Math.floor(now / quarterHour) + 1) * quarterHour
  db.prepare('INSERT OR IGNORE INTO card_notices(id,destination,route,due,notice) VALUES (?,?,?,?,?)')
    .run(id, destination, route, due, JSON.stringify(notice))
}

// The caller owns the transaction. Freeze membership and the exact payload before any I/O.
// The first member's unique id stays the request id across retries and restarts.
/** @param {Set<string>} [eligible] */
export function prepareNotices(db, destination, enabled, now, eligible) {
  const rows = db.prepare('SELECT * FROM card_notices WHERE destination=? AND batch IS NULL ORDER BY rowid').all(destination)
  const groups = new Map()
  for (const row of rows) {
    if (eligible && !eligible.has(row.id)) continue
    if (row.due > now && enabled(row.route)) continue
    if (!groups.has(row.route)) groups.set(row.route, [])
    groups.get(row.route).push({ id: row.id, ...JSON.parse(row.notice) })
  }
  for (const group of groups.values()) {
    let ids = []
    let lines = []
    let lastCard
    const flush = () => {
      if (!ids.length) return
      const body = [ids.length + ' card notices of the last 15 minutes', ...lines].join('\n')
      db.prepare('UPDATE card_notices SET batch=? WHERE id IN (SELECT value FROM json_each(?))').run(ids[0], JSON.stringify(ids))
      db.prepare('UPDATE card_notices SET body=? WHERE id=?').run(body, ids[0])
      ids = []
      lines = []
    }
    for (const { id, card, line, url } of group.sort((a, b) => a.card.localeCompare(b.card))) {
      const entry = line + (lastCard === card ? '' : ' · ' + url)
      // Reserve space for the count within the inbox message limit.
      if (lines.join('\n').length + entry.length > 3950) flush()
      ids.push(id)
      lines.push(entry)
      lastCard = card
    }
    flush()
  }
}
