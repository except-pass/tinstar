import { decisionDestinations, recipientNames } from './cardNotices.js'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { describeJournalFault, isJournalBusyError, retryJournalBusy } from './journal.js'
import { normalizeActorTarget, resolveOwnerRoute, workflowCompletionTopic } from './ownerRouting.js'
import { recordStatePoll, subjectToken } from './state.js'

const host = '127.0.0.1'
const port = 18573

const webhookPath = '/webhooks/jira'
const bodyLimit = 1024 * 1024
const previewLimit = 4096
const issueKey = /^[A-Z][A-Z0-9_]{0,99}-[1-9]\d{0,29}$/
const nativeIdentifier = /^[a-zA-Z0-9:_-]{1,160}$/
const customField = /^customfield_[1-9]\d*$/
const builtInFields = new Map([
  ['summary', 'summary'], ['description', 'description'], ['status', 'status'],
])
const projectFields = new Set(['owner', 'decisions', 'blockerType', 'blockerTarget', 'blockerCondition'])
const decoder = new TextDecoder('utf-8', { fatal: true })
const has = (value, key) => value != null && Object.hasOwn(value, key)
export const nativeId = value => {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return undefined
  return (typeof value === 'string' || typeof value === 'number') && /^[1-9]\d{0,29}$/.test(String(value)) ? String(value) : undefined
}
const tokenLike = /\b(?:ATATT|ATCTT|ntn_|secret_|sk-|github_pat_|gh[pousr]_)[a-zA-Z0-9_.~-]{16,}\b/g

export class JiraWebhookConfigurationError extends Error {}

export function jiraConfig(raw, ownerRouting) {
  const { site, cloudId, projectId, fields, webhook = true, dependencyNotices, suppressSelfComments = true } = raw ?? {}
  if (typeof site !== 'string' || !/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/.test(site) ||
      typeof cloudId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(cloudId) ||
      !nativeId(projectId)) {
    throw new JiraWebhookConfigurationError('Jira configuration needs a Cloud site URL, cloud ID, immutable project ID')
  }
  if (typeof webhook !== 'boolean') throw new JiraWebhookConfigurationError('jira.webhook must be true or false')
  const { catchup = false, catchupLookbackMinutes = 60 } = raw
  if (typeof catchup !== 'boolean' || (catchup && !webhook)) {
    throw new JiraWebhookConfigurationError('jira.catchup must be a boolean and requires the webhook listener when enabled')
  }
  // Bound accidental first-run scans to one week even if the unit is mistaken.
  if (!Number.isSafeInteger(catchupLookbackMinutes) || catchupLookbackMinutes < 1 || catchupLookbackMinutes > 10080) {
    throw new JiraWebhookConfigurationError('jira.catchupLookbackMinutes must be between 1 and 10080')
  }
  if (dependencyNotices !== undefined && typeof dependencyNotices !== 'boolean') {
    throw new JiraWebhookConfigurationError('jira.dependencyNotices must be true or false')
  }
  if (typeof suppressSelfComments !== 'boolean') {
    throw new JiraWebhookConfigurationError('jira.suppressSelfComments must be true or false')
  }
  if (webhook && (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
      Object.keys(fields).length !== projectFields.size ||
      Object.entries(fields).some(([key, id]) => !projectFields.has(key) || typeof id !== 'string' || !customField.test(id)) ||
      new Set(Object.values(fields)).size !== Object.keys(fields).length)) {
    throw new JiraWebhookConfigurationError('Jira requires all five distinct native custom field IDs')
  }
  const hasBlockerTarget = typeof fields?.blockerTarget === 'string' && customField.test(fields.blockerTarget)
  if (dependencyNotices === true && !hasBlockerTarget) {
    throw new JiraWebhookConfigurationError('jira.dependencyNotices requires fields.blockerTarget')
  }
  const normalizedCloud = cloudId.toLowerCase()
  return {
    fields, webhook, ownerRouting, catchup, catchupLookbackMinutes,
    dependencyNotices: dependencyNotices ?? hasBlockerTarget,
    suppressSelfComments,
    source: {
      source_id: `jira:cloud:${normalizedCloud}:project:${projectId}`, provider: 'jira', cloud_id: normalizedCloud,
      site, project_id: String(projectId), home_path: null, type: 'ticket', coverage: 'signed-project-webhooks',
      ...(catchup ? { catchup } : {}),
    },
  }
}

export const jiraStateInterval = 60
export const jiraStateSource = ({ source }) => ({ ...source,
  source_id: `${source.source_id}:state`, coverage: 'configured immutable Jira issue IDs',
  command: 'Jira REST GET /issue', mode: 'live',
})

export function jiraStateIssueIds(raw) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.some(id => !nativeId(id))) {
    throw new JiraWebhookConfigurationError('jira.stateIssues must list immutable Jira issue IDs')
  }
  return [...new Set(raw.map(nativeId))]
}

const credentialKey = String.raw`(?:[a-z][a-z0-9_-]{0,48}[_-])?(?:password|passwd|token|api[_ -]?key|secret|authorization)`
const nextCredential = (quote) => String.raw`(?:\{?${quote}${credentialKey}${quote}[ \t]*[:=]|\b["']?${credentialKey}["']?[ \t]*[:=][ \t]*${quote}(?![ \t]*(?:[\r\n]|$))(?:(?:\\[^\r\n]|[^${quote}\\\r\n])*${quote}|(?:\\[\s\S]|[^${quote}\\])*${quote}(?=[ \t]*(?:[\r\n,;})>\]]|$))))`
const quotedValue = (quote) => String.raw`${quote}(?:(?:\\[\s\S]|(?!${nextCredential(quote)})[^${quote}\\])*${quote}|(?:(?!${nextCredential(quote)})[^\r\n])*)`
const quotedCredential = String.raw`${quotedValue('"')}|${quotedValue("'")}`
const credentialAssignment = new RegExp(String.raw`((?:(["'])${credentialKey}\2|\b${credentialKey})\s*[:=]\s*)(?:${quotedCredential}|(?!\[credential omitted\])((?:(?![,;][ \t]*(?:[a-z_][\w-]*[ \t]*=|(?:"${credentialKey}"|'${credentialKey}'|${credentialKey})[ \t]*[:=]))[^\s"'])+))`, 'gi')

function normalizePreview(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')
}

function preview(text, secret) {
  const normalizedSecret = normalizePreview(secret)
  const normalized = normalizePreview(text.replaceAll(secret, '[credential omitted]'))
  return (normalizedSecret ? normalized.replaceAll(normalizedSecret, '[credential omitted]') : normalized)
    .replace(tokenLike, '[credential omitted]')
    .replace(/((?:\bauthorization|"authorization"|'authorization')[ \t]*[:=][ \t]*(?:\r?\n[ \t]+)?)(?:basic|bearer)(?:[ \t]*\r?\n[ \t]+|[ \t]+)[a-z0-9._~+\/=-]+/gi, '$1[credential omitted]')
    .replace(/\bbearer\s+[a-zA-Z0-9._~+\/=-]{12,}/gi, '[credential omitted]')
    .replace(/\bbasic\s+([a-z0-9+\/=]+)/gi, (match, token) => {
      try {
        const decoded = atob(token)
        const encoded = btoa(decoded)
        if ((token === encoded || token === encoded.replace(/=+$/, '')) &&
          decoded.includes(':') && !/[\x00-\x1f\x7f]/.test(decoded)) return '[credential omitted]'
      } catch {
        return match
      }
      return match
    })
    .replace(credentialAssignment, (_match, prefix, keyQuote, bareValue, offset, source) => {
      let suffix = ''
      if (bareValue) {
        const closer = { '(': ')', '[': ']', '{': '}', '<': '>' }[source[offset - 1]]
        const jsonObject = keyQuote === '"' && source.lastIndexOf('{', offset - 1) >
          Math.max(source.lastIndexOf('}', offset - 1), source.lastIndexOf('\n', offset - 1))
        const delimiter = closer ?? (jsonObject ? '}' : '')
        if (delimiter && bareValue.endsWith(delimiter)) suffix = delimiter
        else if (jsonObject && bareValue.endsWith(',')) suffix = ','
      }
      return keyQuote ? `${prefix}"[credential omitted]"${suffix}` : `${prefix}[credential omitted]${suffix}`
    })
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[credential omitted]@')
}

function textOf(value, onOmission, depth = 0) {
  if (typeof value === 'string' || value === null) return value
  if (depth === 24 || typeof value !== 'object' || !value) {
    onOmission()
    return undefined
  }
  if (value.type === 'text' && typeof value.text === 'string') return value.text
  if (value.type === 'hardBreak') return '\n'
  if (!Array.isArray(value.content)) {
    onOmission()
    return undefined
  }
  const children = value.content.map(child => textOf(child, onOmission, depth + 1))
  return children.filter(child => child !== undefined).join(['paragraph', 'heading', 'codeBlock'].includes(value.type) ? '' : '\n')
}

function boundPreview(text, limit = previewLimit) {
  return text.length > limit ? text.slice(0, limit).toWellFormed() + '…' : text
}

function projector(secret) {
  return (value, onOmission = () => {}) => {
    const text = textOf(value, onOmission)
    if (typeof text !== 'string') return text
    return boundPreview(preview(text, secret))
  }
}

export function scopedIssue(engine, issue) {
  const id = nativeId(issue?.id)
  if (!id || typeof issue?.key !== 'string' || !issueKey.test(issue.key)) return undefined
  const { source } = engine
  if (nativeId(issue.fields?.project?.id) !== source.project_id) return undefined
  if (issue.self !== undefined) {
    try {
      const self = new URL(issue.self)
      if (self.origin !== source.site || self.username || self.password) return undefined
    } catch {
      return undefined
    }
  }
  return { id, key: issue.key, fields: issue.fields }
}

function changedField(item, fields) {
  if (typeof item?.fieldId === 'string' && item.fieldId) {
    return builtInFields.get(item.fieldId) ?? Object.keys(fields).find(name => fields[name] === item.fieldId)
  }
  if (typeof item?.field !== 'string') return undefined
  if (item.fieldtype === 'custom') return undefined
  return builtInFields.get(item.field)
}

function side(item, key, redact) {
  const text = item[key + 'String']
  if (typeof text === 'string') return redact(text)
  const value = item[key]
  const id = nativeId(value)
  if (id || (typeof value === 'string' && issueKey.test(value))) return value
  if (has(item, key + 'String') && text === null && value == null) return null
  return undefined
}

function eventTime(timestamp) {
  if (!Number.isInteger(timestamp) || timestamp <= 0 || timestamp > 8_640_000_000_000_000) return null
  return new Date(timestamp).toISOString()
}

export const restrictedComment = event => event.event_type === 'ticket.comment.created' &&
  event.evidence?.source_reference?.comment_visibility_restricted === true

const ownerRoutedTypes = new Set(['ticket.status.changed', 'ticket.comment.created', 'ticket.owner.changed'])

/**
 * Extract the Tin Star caller name from a comment's audit line, if present.
 * @param {unknown} commentText
 */
export function auditCaller(commentText) {
  if (typeof commentText !== 'string') return null
  const lines = commentText.split('\n').map(line => line.trim()).filter(Boolean)
  const attached = /^Attached .+ via Tin Star \(([^()\n]+)\) \[Jira attachment \d+\]$/.exec(lines[0] ?? '')
  if (attached) return attached[1].trim() || null
  for (const candidate of [lines.at(-1), lines[0]]) {
    if (!candidate || candidate.startsWith('>')) continue
    const match = /^[^\n]*?\bvia Tin Star \(([^()\n]+)\)$/.exec(candidate)
    if (match) return match[1].trim() || null
  }
  return null
}

/**
 * Match a Waiting For blocker target that names the changed ticket by key or Jira browse URL.
 * @param {unknown} target
 * @param {string} key
 * @param {string} [site]
 */
export function matchesDependencyTarget(target, key, site) {
  if (typeof target !== 'string' || typeof key !== 'string') return false
  const normalizedKey = key.trim().toUpperCase()
  if (!normalizedKey) return false
  const trimmed = target.trim()
  if (trimmed.length >= normalizedKey.length && trimmed.slice(0, normalizedKey.length).toUpperCase() === normalizedKey) {
    const suffix = trimmed.slice(normalizedKey.length)
    return suffix === '' || !/^\d/.test(suffix)
  }
  try {
    const url = new URL(trimmed)
    const browse = /^\/browse\/([^/]+)\/?$/.exec(url.pathname)
    return url.protocol === 'https:' && (site === undefined || url.origin === site) &&
      browse?.[1].toUpperCase() === normalizedKey
  } catch {
    return false
  }
}

function isSelfAuthoredComment(entry, ownerValue, commentBody) {
  if (entry.event_type !== 'ticket.comment.created' || typeof ownerValue !== 'string' || !ownerValue.trim()) return false
  const caller = auditCaller(textOf(commentBody, () => {}) ?? entry.change?.after)
  return caller !== null && caller === ownerValue.trim()
}

function changelogItem(items, fieldId, builtInName) {
  if (!Array.isArray(items)) return undefined
  return items.find(item => item?.fieldId === fieldId || (builtInName && item?.fieldtype !== 'custom' && item?.field === builtInName))
}

function changelogValue(item) {
  if (!item) return undefined
  if (typeof item.toString === 'string') return item.toString
  if (item.toString === null && item.to == null) return null
  return undefined
}

function fieldText(value, redact) {
  if (value == null) return value === null ? null : undefined
  if (typeof value === 'string') return redact(value)
  const projected = redact(value)
  return typeof projected === 'string' ? projected : undefined
}

async function actorWaitingNotice(config, token, issue, body, items, ownerValue, redact, reads) {
  const actors = config.ownerRouting?.actors
  if (!actors || body?.webhookEvent !== 'jira:issue_updated' || !Array.isArray(items)) return { unmappedActors: 0 }
  const { fields } = config
  const statusItem = changelogItem(items, 'status', 'status')
  const typeItem = changelogItem(items, fields.blockerType)
  const targetItem = changelogItem(items, fields.blockerTarget)
  const conditionItem = changelogItem(items, fields.blockerCondition)
  const fromStatus = statusItem ? side(statusItem, 'from', redact) : undefined
  const toStatus = statusItem ? side(statusItem, 'to', redact) : undefined
  if (statusItem && toStatus !== undefined && toStatus !== 'Waiting For') return { unmappedActors: 0 }
  const enteredWaitingFor = toStatus === 'Waiting For' && fromStatus !== 'Waiting For'
  const typeChanged = typeItem !== undefined && side(typeItem, 'from', redact) !== side(typeItem, 'to', redact)
  const targetChanged = targetItem !== undefined && side(targetItem, 'from', redact) !== side(targetItem, 'to', redact)
  if (!enteredWaitingFor && !typeChanged && !targetChanged) return { unmappedActors: 0 }

  let status = toStatus ?? (typeof issue.fields?.status?.name === 'string' ? issue.fields.status.name : undefined)
  let blockerType = changelogValue(typeItem)
  if (blockerType === undefined && has(issue.fields, fields.blockerType)) {
    const raw = issue.fields[fields.blockerType]
    blockerType = raw === null ? null : typeof raw?.value === 'string' ? raw.value : undefined
  }
  let blockerTarget = targetItem ? side(targetItem, 'to', redact) : undefined
  if (blockerTarget === undefined && has(issue.fields, fields.blockerTarget)) {
    blockerTarget = fieldText(issue.fields[fields.blockerTarget], redact)
  }
  if ((status !== undefined && status !== 'Waiting For') ||
      (blockerType !== undefined && blockerType !== 'Actor') ||
      (blockerTarget !== undefined && (typeof blockerTarget !== 'string' || !blockerTarget.trim()))) return { unmappedActors: 0 }

  let blockerCondition = conditionItem ? side(conditionItem, 'to', redact) : undefined
  if (blockerCondition === undefined && has(issue.fields, fields.blockerCondition)) {
    blockerCondition = fieldText(issue.fields[fields.blockerCondition], redact)
  }
  let owner = ownerValue
  if ((status === undefined || blockerType === undefined || blockerTarget === undefined ||
      blockerCondition === undefined || owner === undefined) && token) {
    const read = await readJiraIssue(config, token, issue.id, { includeWaitFields: true, fetchIssue: reads?.request, signal: reads?.signal })
    if (read.kind !== 'tsw') {
      if (reads) throw new Error('Jira Actor wait lookup unavailable')
      console.error('Jira Actor wait lookup unavailable; continuing without Actor notice')
      return { unmappedActors: 0 }
    }
    if (status === undefined) status = read.status
    if (blockerType === undefined) blockerType = read.blockerType
    if (blockerTarget === undefined) blockerTarget = fieldText(read.blockerTarget, redact)
    if (blockerCondition === undefined) blockerCondition = fieldText(read.blockerCondition, redact)
    if (owner === undefined) owner = read.owner
  }

  if (status !== 'Waiting For' || blockerType !== 'Actor' || typeof blockerTarget !== 'string' || !blockerTarget.trim()) {
    return { unmappedActors: 0 }
  }
  const trimmedTarget = blockerTarget.trim()
  const normalized = normalizeActorTarget(trimmedTarget)
  const actorHome = normalized && Object.hasOwn(actors, normalized) ? actors[normalized] : undefined
  if (!actorHome) return { unmappedActors: 1 }
  if (!config.ownerRouting.enabledHomes.has(actorHome)) return { unmappedActors: 0 }

  const previousTarget = targetItem ? side(targetItem, 'from', redact) : undefined
  const changelogId = nativeId(body.changelog?.id)
  const unblocksWhen = typeof blockerCondition === 'string' ? blockerCondition.trim() : ''
  const ownerText = typeof owner === 'string' && owner.trim() ? redact(owner.trim()) : ''
  return {
    unmappedActors: 0,
    event: {
      schema: 'event-publisher.event.v1',
      event_type: 'ticket.actor.waiting',
      source: {
        provider: 'jira', source_id: config.source.source_id, cloud_id: config.source.cloud_id,
        site: config.source.site, project_id: config.source.project_id,
        delivery_id: body._deliveryId,
      },
      subject: { type: 'ticket', id: `jira:ticket:${config.source.cloud_id}:${issue.id}` },
      observed_at: body._observedAt,
      occurred_at: eventTime(body.timestamp),
      observation: { method: 'webhook', read_method: 'jira-admin-webhook', coverage: config.source.coverage },
      related: [],
      change: {
        field: 'blockerTarget',
        ...(previousTarget !== undefined ? { before: previousTarget } : {}),
        after: trimmedTarget,
        blocker_type: 'Actor',
        actor_home: actorHome,
        ...(ownerText ? { owner: ownerText } : {}),
        ...(unblocksWhen ? { unblocks_when: unblocksWhen } : {}),
      },
      evidence: {
        source_reference: {
          interface: 'Jira Cloud admin webhook', issue_id: issue.id, issue_key: issue.key,
          webhook_event: body.webhookEvent, ...(changelogId ? { changelog_id: changelogId } : {}),
        },
        confidence_basis: 'signed Jira delivery',
      },
      jiraOwnerRoute: actorHome,
      jiraOwnerNotice: { owner: ownerText || null, status: 'Waiting For' },
    },
  }
}

async function statusCaller(config, token, issueId, changelog, reads) {
  let metadata = changelog.historyMetadata
  if (!has(changelog, 'historyMetadata')) {
    const id = nativeId(changelog.id)
    if (!token || !id || !Number.isSafeInteger(Number(id))) return
    try {
      const page = await jiraPost(config, token, `issue/${issueId}/changelog/list`,
        { changelogIds: [Number(id)] }, 'Jira changelog', reads)
      if (!Array.isArray(page?.histories)) return
      metadata = page.histories.find(row => nativeId(row?.id) === id)?.historyMetadata
    } catch {
      // Attribution is optional. Keep the notice when Jira cannot confirm it.
      return
    }
  }
  if (metadata?.type === 'tinstar.caller') return metadata.extraData?.caller
}

async function journalOwnerRoute(config, token, issue, body, deliveryId, observedAt, events, redact, reads) {
  if (!config.ownerRouting) return { events, unrouted: 0, unmappedActors: 0 }
  const items = body.changelog?.items
  const settings = config.ownerRouting.cardNotices
  const now = Date.now()
  const routable = entry => (ownerRoutedTypes.has(entry.event_type) ||
    (entry.event_type === 'ticket.created' && Date.parse(settings?.until) > now)) && !restrictedComment(entry)
  const hasRoutable = events.some(routable)
  const hasComment = events.some(entry => entry.event_type === 'ticket.comment.created' && !restrictedComment(entry))
  const ownerChange = changelogItem(items, config.fields.owner)
  const hasNewOwner = typeof ownerChange?.toString === 'string' || (ownerChange?.toString === null && ownerChange.to == null)
  let ownerValue = hasNewOwner ? ownerChange.toString : has(issue.fields, config.fields.owner) ? (issue.fields[config.fields.owner]?.value ?? null) : undefined
  let issueStatus = typeof issue.fields?.status?.name === 'string' ? issue.fields.status.name : undefined
  if (hasRoutable && ((ownerValue === undefined && !has(issue.fields, config.fields.owner)) || (hasComment && issueStatus === undefined)) && token) {
    const read = await readJiraIssue(config, token, issue.id, {
      fetchIssue: reads?.request, signal: reads?.signal,
      includeOwner: ownerValue === undefined,
      includeStatus: hasComment && issueStatus === undefined,
    })
    if (read.kind !== 'tsw') throw new Error('Jira Owner read unavailable')
    if (ownerValue === undefined) ownerValue = read.owner
    if (issueStatus === undefined && read.status !== undefined) issueStatus = read.status
  }

  const { route, unrouted: entryUnrouted } = resolveOwnerRoute(config.ownerRouting, typeof ownerValue === 'string' ? ownerValue : null)
  const bundled = recipientNames(settings, route, now)
  const checkStatus = typeof route === 'string' && config.ownerRouting.selfStatusOwners?.has(ownerValue) &&
    events.some(entry => entry.event_type === 'ticket.status.changed')
  let caller
  if (body.changelog && (checkStatus || (bundled && events.length))) {
    caller = await statusCaller(config, token, issue.id, body.changelog, reads)
  }
  const selfStatus = !bundled && checkStatus && caller === ownerValue
  let unrouted = 0
  const routedEvents = events.map(entry => {
    if (!routable(entry) || (entry.event_type === 'ticket.created' && !bundled)) return entry
    const selfComment = isSelfAuthoredComment(entry, ownerValue, body.comment?.body)
    if (!bundled && selfComment && config.suppressSelfComments) return entry
    if (selfStatus && entry.event_type === 'ticket.status.changed') return entry
    if (entryUnrouted) unrouted += 1
    let next = entry
    if (entry.event_type === 'ticket.comment.created' && (issueStatus !== undefined || selfComment)) {
      next = {
        ...next,
        evidence: {
          ...next.evidence,
          source_reference: {
            ...next.evidence.source_reference,
            ...(issueStatus !== undefined ? { issue_status: issueStatus } : {}),
            ...(selfComment ? { comment_author_is_owner: true } : {}),
          },
        },
      }
    }
    if (route === undefined) return next
    const status = entry.event_type === 'ticket.status.changed' && typeof entry.change?.after === 'string'
      ? entry.change.after : issueStatus
    return { ...next, jiraOwnerRoute: route, jiraOwnerNotice: {
      owner: typeof ownerValue === 'string' && ownerValue.trim() ? redact(ownerValue.trim()) : null,
      status: typeof status === 'string' && status ? status : null,
    } }
  })

  const statusEvent = routedEvents.find(entry => entry.event_type === 'ticket.status.changed' && typeof entry.change?.after === 'string' && entry.change.after)
  if (statusEvent && config.dependencyNotices && config.fields?.blockerTarget && token) {
    try {
      const waiting = await jiraWaitingDependencies(config, token, issue.key, issue.id, reads)
      for (const card of waiting) {
        const { route, unrouted: cardUnrouted } = resolveOwnerRoute(config.ownerRouting, card.owner)
        if (cardUnrouted) unrouted += 1
        if (typeof route !== 'string') continue
        routedEvents.push({
          schema: 'event-publisher.event.v1',
          event_type: 'ticket.dependency.changed',
          source: statusEvent.source,
          subject: { type: 'ticket', id: `jira:ticket:${config.source.cloud_id}:${card.id}` },
          observed_at: statusEvent.observed_at,
          occurred_at: statusEvent.occurred_at,
          observation: { method: 'webhook', read_method: 'jira-admin-webhook', coverage: config.source.coverage },
          related: [],
          change: {
            field: 'status',
            ...(Object.hasOwn(statusEvent.change, 'before') ? { before: statusEvent.change.before } : {}),
            after: statusEvent.change.after,
            dependency_issue_key: issue.key,
            waiting_issue_key: card.key,
          },
          evidence: {
            source_reference: {
              interface: 'Jira Cloud admin webhook',
              issue_id: card.id,
              issue_key: card.key,
              dependency_issue_id: issue.id,
              dependency_issue_key: issue.key,
              webhook_event: statusEvent.evidence.source_reference.webhook_event,
              ...(statusEvent.evidence.source_reference.changelog_id ? { changelog_id: statusEvent.evidence.source_reference.changelog_id } : {}),
            },
            confidence_basis: 'signed Jira delivery',
          },
          jiraOwnerRoute: route,
          jiraOwnerNotice: { owner: typeof card.owner === 'string' && card.owner.trim() ? card.owner.trim() : null,
            status: 'Waiting For' },
        })
      }
    } catch (error) {
      if (reads) throw error
      console.error('Jira dependency notice lookup failed; continuing')
    }
  }

  const actorResult = await actorWaitingNotice(config, token, issue, { ...body, _deliveryId: deliveryId, _observedAt: observedAt }, items, ownerValue, redact, reads)
  if (actorResult.event) routedEvents.push(actorResult.event)
  // A change can notify several dependency owners. Look up its caller only once.
  if (body.changelog && !bundled && !checkStatus &&
      routedEvents.some(entry => recipientNames(settings, entry.jiraOwnerRoute, now))) {
    caller = await statusCaller(config, token, issue.id, body.changelog, reads)
  }
  if (Date.parse(settings?.until) > now && body.changelog?.historyMetadata?.type === 'tinstar.caller') {
    caller = body.changelog.historyMetadata.extraData?.caller
  }
  if (typeof caller === 'string' && Date.parse(settings?.until) > now && redact(caller) === caller) {
    for (const entry of routedEvents) entry.jiraCaller = caller
  }
  return { events: routedEvents, unrouted, unmappedActors: actorResult.unmappedActors }
}

export function jiraOwnerInbox(event) {
  if (event.source.provider !== 'jira' || typeof event.jiraOwnerRoute !== 'string' || restrictedComment(event)) return null
  const { event_id, event_type, occurred_at, subject, change } = event
  const reference = event.evidence.source_reference
  // In the native work workflow only Answer Decision takes these edges.
  // Block, Park and Cancel also leave Decision and remain status notices.
  const decision = event_type === 'ticket.status.changed' && change.before === 'Decision' &&
    decisionDestinations.has(change.after)
  const type = decision ? 'ticket.decision.answered' : event_type
  const notice = event.jiraOwnerNotice ?? {}
  const site = typeof event.source.site === 'string' ? event.source.site : null
  const body = JSON.stringify({ type, event_id, issue: reference.issue_key, key: reference.issue_key,
    owner: typeof notice.owner === 'string' ? notice.owner : null,
    status: typeof notice.status === 'string' ? notice.status : null,
    ...(site && typeof reference.issue_key === 'string' ? { url: `${site}/browse/${reference.issue_key}` } : {}),
    card: subject.id, occurred_at,
    ...(reference.changelog_id ? { changelog_id: reference.changelog_id } : {}),
    ...(reference.comment_id ? { comment_id: reference.comment_id } : {}),
    ...(reference.dependency_issue_key ? { dependency_issue: reference.dependency_issue_key } : {}),
    // A comment notification points to the source. Jira applies its own
    // visibility checks when the recipient reads it, and no comment runs as instructions.
    ...(event_type === 'ticket.comment.created' ? {} : { change }),
    ...(decision ? { transition: 'Answer Decision' } : {}),
  })
  let headline = 'Tin Star observed a Jira event. Check the card for current details.'
  if (type === 'ticket.dependency.changed') {
    headline = `${reference.dependency_issue_key}, which ${reference.issue_key} waits on, moved to ${change.after}. Recheck ${reference.issue_key}.`
  } else if (type === 'ticket.actor.waiting') {
    const ownerPart = change.owner ? ` (${change.owner})` : ''
    const conditionPart = typeof change.unblocks_when === 'string' && change.unblocks_when.trim()
      ? `: ${change.unblocks_when.replace(/\s+/g, ' ').trim()}` : '.'
    headline = `${reference.issue_key}${ownerPart} is waiting on you${conditionPart}`
  } else if (type === 'ticket.comment.created' && reference.issue_status === 'Waiting For' && !reference.comment_author_is_owner) {
    headline = `Someone else commented on ${reference.issue_key}, which is in Waiting For. This may be what it waits on.`
  }
  return { schema: 'tinstar.inbox.v1', kind: 'jira_event', event_id, event_type: type,
    topic: `inbox.mate.${event.jiraOwnerRoute}`, body: `${headline}\n${body}` }
}

function normalize(config, body, issue, delivery, observedAt, secret) {
  const redact = projector(secret)
  const { webhookEvent: event, timestamp } = body
  const { source, fields } = config
  const changelogId = nativeId(body.changelog?.id)
  const commentId = event === 'comment_created' && nativeId(body.comment?.id)
  const accountId = user => typeof user?.accountId === 'string' && nativeIdentifier.test(user.accountId) ? redact(user.accountId) : undefined
  const actor = accountId(body.user)
  const author = commentId ? accountId(body.comment?.author) : undefined
  const native = event === 'jira:issue_created' ? `created:${issue.id}` :
    event === 'jira:issue_updated' && changelogId ? `changelog:${issue.id}:${changelogId}` :
      commentId ? `comment:created:${issue.id}:${commentId}` : null
  const envelope = {
    schema: 'event-publisher.event.v1',
    source: {
      provider: 'jira', source_id: source.source_id, cloud_id: source.cloud_id, site: source.site,
      project_id: source.project_id, delivery_id: delivery,
    },
    subject: { type: 'ticket', id: `jira:ticket:${source.cloud_id}:${issue.id}` },
    observed_at: observedAt, occurred_at: eventTime(timestamp),
    observation: { method: 'webhook', read_method: 'jira-admin-webhook', coverage: source.coverage },
    related: [],
    evidence: {
      source_reference: {
        interface: 'Jira Cloud admin webhook', issue_id: issue.id, issue_key: issue.key,
        webhook_event: event, ...(changelogId ? { changelog_id: changelogId } : {}),
        ...(commentId ? { comment_id: commentId } : {}), ...(actor ? { account_id: actor } : {}),
        ...(author ? { comment_author_id: author } : {}),
      },
      confidence_basis: 'signed Jira delivery',
    },
  }
  const entry = (suffix, change, omissions = []) => ({
    ...envelope, event_type: `ticket.${suffix}`, change,
    ...(omissions.length ? { observation: { ...envelope.observation, projection_omissions: omissions } } : {}),
  })
  let events = []
  let reason
  if (event === 'jira:issue_created') {
    const after = Object.fromEntries([
      ['summary', redact(issue.fields.summary)], ['status', redact(issue.fields.status?.name)],
      ['issue_type', redact(issue.fields.issuetype?.name)],
    ].filter(([, value]) => typeof value === 'string'))
    events = [entry('created', { after })]
  } else if (event === 'jira:issue_updated') {
    if (!Array.isArray(body.changelog?.items)) {
      reason = 'Jira update omitted changelog items'
    } else {
      for (const item of body.changelog.items) {
        const field = changedField(item, fields)
        if (!field) continue
        const before = side(item, 'from', redact)
        const after = side(item, 'to', redact)
        const omissions = []
        if (before === undefined) omissions.push('before')
        if (after === undefined) omissions.push('after')
        if (omissions.length) reason = 'Jira omitted values for a tracked change'
        events.push(entry(`${field}.changed`, {
          field, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }),
        }, omissions))
      }
    }
  } else if (event === 'comment_created') {
    if (!commentId) {
      reason = 'Jira comment delivery omitted a native comment ID'
    } else {
      const restricted = body.comment.visibility != null
      if (restricted) envelope.evidence.source_reference.comment_visibility_restricted = true
      const content = restricted ? undefined : redact(body.comment.body, () => {
        reason = 'Jira comment body could only be partially projected'
      })
      events = [entry('comment.created', {
        field: 'comment', ...(content === undefined ? {} : { after: content }),
      }, reason ? ['comment body'] : [])]
    }
  }
  return { events, native, observedAt, reason }
}

export function routingProjector(secret, token) {
  return value => {
    const hidden = projector(secret)(value)
    return token.length >= 12 && typeof hidden === 'string' ? projector(token)(hidden) : hidden
  }
}

export async function prepareJiraDelivery(config, token, issue, body, deliveryId, observedAt, secret, reads) {
  const notice = normalize(config, body, issue, deliveryId, observedAt, secret)
  // Avoid routing reads for receipts already committed by either observer.
  // The journal still decides the winner atomically after all network I/O.
  if (reads && (!notice.events.length || await reads.hasDelivery(notice.native))) return null
  const routed = await journalOwnerRoute(config, token, issue, body, deliveryId, observedAt,
    notice.events, routingProjector(secret, token), reads)
  return { ...notice, ...routed }
}

const acceptedEvents = new Set(['jira:issue_created', 'jira:issue_updated', 'comment_created'])
const linkEvents = new Set(['issuelink_created', 'issuelink_deleted'])

function validDeliveryId(id, secret) {
  return typeof id === 'string' && /^[!-~]{1,256}$/.test(id) && preview(id, secret) === id
}

// Issue-link payloads name both issue ids and no project. Journal a link only
// when a GET shows that at least one side is in the configured project. The
// other side is its key when that read matches, and the literal "[redacted]"
// when it is another project or cannot be read. A foreign issue's key and id
// are never journaled or logged.
function parseLink(body) {
  const link = body?.issueLink
  const id = nativeId(link?.id)
  const sourceId = nativeId(link?.sourceIssueId)
  const destinationId = nativeId(link?.destinationIssueId)
  if (!id || !sourceId || !destinationId) return undefined
  const type = link.issueLinkType
  return {
    id, sourceId, destinationId,
    outward: typeof type?.outwardName === 'string' ? type.outwardName : undefined,
    inward: typeof type?.inwardName === 'string' ? type.inwardName : undefined,
  }
}

export async function readBounded(response) {
  const reader = response.body?.getReader()
  if (!reader) return undefined
  const chunks = []
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
      bytes += value.byteLength
      // Same ceiling as a webhook body, so one issue read cannot pin more
      // memory than a delivery the listener already accepts.
      if (bytes > bodyLimit) {
        await reader.cancel()
        return undefined
      }
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
}

export const jiraRestBase = (config, version = 3) => `https://api.atlassian.com/ex/jira/${config.source.cloud_id}/rest/api/${version}`

export async function readJiraIssue(config, token, identifier, { includeStatus = false, includeOwner = false, includeWaitFields = false, fetchIssue = fetch, signal } = {}) {
  const requestedId = nativeId(identifier)
  if (!requestedId && (typeof identifier !== 'string' || !issueKey.test(identifier))) return { kind: 'unreadable' }
  if (!token) return { kind: 'transient' }
  const fields = includeWaitFields
    ? ['project', 'key', 'status', config.fields.owner, config.fields.blockerType, config.fields.blockerTarget, config.fields.blockerCondition].join(',')
    : includeOwner && includeStatus ? `project,key,status,${config.fields.owner}`
    : includeOwner ? `project,key,${config.fields.owner}`
    : includeStatus ? 'project,key,status,updated' : 'project,key'
  const url = `${jiraRestBase(config)}/issue/${encodeURIComponent(identifier)}?fields=${fields}`
  let response
  try {
    // Stop a stalled read before the webhook socket is destroyed, and refuse
    // redirects so the bearer token stays on the configured Jira cloud.
    response = await fetchIssue(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`,
        ...(includeStatus || includeWaitFields ? { 'Accept-Language': 'en', 'X-Force-Accept-Language': 'true' } : {}) },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    })
  } catch {
    return { kind: 'transient' }
  }
  if (response.status !== 200) {
    await response.body?.cancel()
    const retryable = [401, 403, 408, 429].includes(response.status) || response.status >= 500
    return { kind: retryable ? 'transient' : response.status === 404 ? 'not-found' : 'unreadable' }
  }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > bodyLimit) {
    await response.body?.cancel()
    return { kind: 'unreadable' }
  }
  let bytes
  try {
    bytes = await readBounded(response)
  } catch {
    return { kind: 'transient' }
  }
  if (!bytes) return { kind: 'unreadable' }
  try {
    const payload = JSON.parse(decoder.decode(bytes))
    const id = nativeId(payload?.id)
    const key = typeof payload?.key === 'string' && issueKey.test(payload.key) ? payload.key : null
    const project = nativeId(payload?.fields?.project?.id)
    if (!id || !key || !project || (requestedId ? id !== requestedId : key !== identifier)) return { kind: 'unreadable' }
    if (project !== config.source.project_id) return { kind: 'foreign' }
    if (includeWaitFields) {
      const ownerField = payload.fields[config.fields.owner]
      const blockerTypeField = payload.fields[config.fields.blockerType]
      return {
        kind: 'tsw', id, key,
        status: typeof payload.fields.status?.name === 'string' ? payload.fields.status.name : null,
        owner: ownerField === null ? null : typeof ownerField?.value === 'string' ? ownerField.value : null,
        blockerType: blockerTypeField === null ? null : typeof blockerTypeField?.value === 'string' ? blockerTypeField.value : null,
        blockerTarget: payload.fields[config.fields.blockerTarget] ?? null,
        blockerCondition: payload.fields[config.fields.blockerCondition] ?? null,
      }
    }
    if (includeOwner) {
      const field = payload.fields[config.fields.owner]
      if (field !== null && typeof field?.value !== 'string') return { kind: 'unreadable' }
      const status = includeStatus ? (typeof payload.fields.status?.name === 'string' ? payload.fields.status.name : null) : undefined
      return { kind: 'tsw', id, key, owner: field?.value ?? null, ...(includeStatus ? { status } : {}) }
    }
    if (!includeStatus) return { kind: 'tsw', id, key }
    const status = payload.fields.status?.name
    const updated = Date.parse(payload.fields.updated)
    return typeof status === 'string' && status && Number.isFinite(updated)
      ? { kind: 'tsw', id, key, status, updated }
      : { kind: 'unreadable' }
  } catch {
    return { kind: 'unreadable' }
  }
}

async function jiraPost(config, token, path, payload, errorContext, { signal, request = fetch } = {}) {
  const url = `${jiraRestBase(config)}/${path}`
  const response = await request(url, {
    method: 'POST', redirect: 'error',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`, 'Accept-Language': 'en', 'X-Force-Accept-Language': 'true',
    },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    body: JSON.stringify(payload),
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new Error(`${errorContext} unavailable`)
  }
  const bytes = await readBounded(response)
  return bytes && JSON.parse(decoder.decode(bytes))
}

export async function* searchJiraJql(config, token, { jql, fields, errorContext, signal, request = fetch }) {
  const cursors = new Set()
  let nextPageToken
  do {
    const body = await jiraPost(config, token, 'search/jql', { jql, fields, maxResults: 100, nextPageToken }, errorContext, { signal, request })
    if (!Array.isArray(body?.issues)) throw new Error(`Incomplete ${errorContext}`)
    for (const issue of body.issues) {
      if (nativeId(issue.fields?.project?.id) !== config.source.project_id) throw new Error(`Unexpected ${errorContext} project`)
      yield issue
    }
    if (body.isLast === true) return
    nextPageToken = body.nextPageToken
    if (typeof nextPageToken !== 'string' || !nextPageToken || cursors.has(nextPageToken)) {
      throw new Error(`Incomplete ${errorContext} cursor`)
    }
    cursors.add(nextPageToken)
  } while (true)
}

export async function jiraWorkflowWaits(config, token, signal, request = fetch) {
  const { blockerType, blockerTarget } = config.fields
  const field = blockerType.slice('customfield_'.length)
  const topics = new Set()
  for await (const issue of searchJiraJql(config, token, {
    jql: `project = ${config.source.project_id} AND status = "Waiting For" AND cf[${field}] = "Event" ORDER BY id`,
    fields: ['project', blockerTarget],
    errorContext: 'Jira workflow wait census',
    signal,
    request,
  })) {
    const target = issue.fields[blockerTarget]
    if (typeof target === 'string' && workflowCompletionTopic.test(target.trim())) topics.add(target.trim())
  }
  return topics
}

async function jiraWaitingDependencies(config, token, key, sourceIssueId, { signal, request = fetch } = {}) {
  const { owner, blockerTarget } = config.fields
  const matches = []
  for await (const candidate of searchJiraJql(config, token, {
    jql: `project = ${config.source.project_id} AND status = "Waiting For" ORDER BY id`,
    fields: ['project', owner, blockerTarget],
    errorContext: 'Jira dependency wait search',
    signal,
    request,
  })) {
    const id = nativeId(candidate.id)
    if (!id || id === sourceIssueId || typeof candidate.key !== 'string' || !issueKey.test(candidate.key) || candidate.key === key) {
      continue
    }
    const rawTarget = candidate.fields?.[blockerTarget]
    const target = typeof rawTarget === 'string' ? rawTarget : textOf(rawTarget, () => {})
    if (!matchesDependencyTarget(target, key, config.source.site)) continue
    const ownerField = candidate.fields?.[owner]
    const ownerValue = typeof ownerField?.value === 'string' ? ownerField.value : null
    matches.push({ id, key: candidate.key, owner: ownerValue })
  }
  return matches
}

export function jiraStateObserver(config, issueIds, token, { fetchIssue = fetch, now = () => new Date() } = {}) {
  const source = jiraStateSource(config)
  return async (journal, signal) => {
    let healthy = true
    let previousBatchAt
    for (let offset = 0; offset < issueIds.length; offset += 4) {
      if (signal?.aborted) return
      const startedAt = now().toISOString()
      const batch = await Promise.all(issueIds.slice(offset, offset + 4).map(async issueId => {
        const result = await readJiraIssue(config, token, issueId, { includeStatus: true, fetchIssue, signal })
        const measured = now()
        const id = `jira:ticket:${source.cloud_id}:${issueId}`
        const exact = result.kind === 'tsw' && result.updated <= measured.getTime()
        return { id, topic: `tinstar.state.jira.ticket.${subjectToken(id)}`,
          state: exact ? { status: result.status } : null, revision: exact ? result.updated : undefined,
          measuredAt: measured.toISOString(),
          evidence: { source_reference: { cloud_id: source.cloud_id, project_id: source.project_id, issue_id: issueId, read_at: measured.toISOString(),
            ...(exact ? { issue_key: result.key, updated_at: new Date(result.updated).toISOString() } : {}) },
          confidence_basis: exact ? 'exact authenticated Jira issue read' : 'Jira issue status unavailable' },
        }
      }))
      if (signal?.aborted) return
      const observedAt = now().toISOString()
      const accepted = await retryJournalBusy(
        () => recordStatePoll(journal, source, { startedAt, observedAt, samples: batch,
          maxAgeMs: 3 * jiraStateInterval * 1000, reason: token ? null : 'Jira state read token is not configured' },
        { previousBatchAt }),
        { signal, tracker: journal?.busyTracker },
      )
      previousBatchAt = observedAt
      healthy = healthy && accepted
    }
    return healthy
  }
}

export async function startJiraWebhook(journal, config, secret, readToken) {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new JiraWebhookConfigurationError('set EVENTS_JIRA_WEBHOOK_SECRET from the Jira admin webhook secret')
  }
  const token = typeof readToken === 'string' ? readToken.trim() : ''
  if (config.ownerRouting?.enabledHomes.size && !token) {
    throw new JiraWebhookConfigurationError('set EVENTS_JIRA_READ_TOKEN before enabling direct Jira Owner routing')
  }
  if (!token) {
    console.error('Jira issue-link events need EVENTS_JIRA_READ_TOKEN; new issue-link deliveries that require lookups will receive HTTP 503 until the token is configured')
  }
  const key = Buffer.from(secret, 'utf8')
  const redact = routingProjector(secret, token)
  const webhookBusyWaitMs = 2000
  const shutdown = new AbortController()
  const withBusyRetry = fn => retryJournalBusy(fn, {
    signal: shutdown.signal,
    tracker: journal?.busyTracker,
    maxWaitMs: webhookBusyWaitMs,
  })
  const readIssue = issueId => readJiraIssue(config, token, issueId)
  const acceptLink = async (delivery, body) => {
    const style = body.issueLink?.issueLinkType?.style
    if (style === 'jira_subtask' || style === 'jira_gh_epic_story') return { status: 204, reason: `unsupported link style ${style}` }
    const link = parseLink(body)
    if (!link) return { status: 400, reason: 'malformed issue link' }
    const action = body.webhookEvent === 'issuelink_deleted' ? 'deleted' : 'created'
    const native = `issuelink:${action}:${link.id}`
    if (await withBusyRetry(() => journal.hasJiraDelivery(config.source.source_id, delivery, native))) return { status: 204, reason: 'duplicate delivery' }
    if (!token) return { status: 503, reason: 'link lookup token unavailable' }
    const [sourceSide, destinationSide] = await Promise.all([readIssue(link.sourceId), readIssue(link.destinationId)])
    if (sourceSide.kind === 'transient' || destinationSide.kind === 'transient') return { status: 503, reason: 'link lookup unavailable' }
    const participants = []
    if (sourceSide.kind === 'tsw') participants.push({ subject: sourceSide, other: destinationSide, name: link.outward })
    if (destinationSide.kind === 'tsw' && destinationSide.id !== sourceSide.id) {
      participants.push({ subject: destinationSide, other: sourceSide, name: link.inward })
    }
    if (!participants.length) return { status: 204, reason: 'no link participants in configured project' }
    const observedAt = new Date().toISOString()
    const phrase = (name, other) => {
      const label = name?.trim().replace(/\s+/g, ' ')
      const target = redact(other.kind === 'tsw' ? other.key : '[redacted]')
      return label ? `${boundPreview(redact(label), previewLimit - target.length - 1)} ${target}` : target
    }
    const events = participants.map(({ subject, other, name }) => {
      const text = phrase(name, other)
      const created = action === 'created'
      return {
        schema: 'event-publisher.event.v1',
        event_type: 'ticket.links.changed',
        source: {
          provider: 'jira', source_id: config.source.source_id, cloud_id: config.source.cloud_id, site: config.source.site,
          project_id: config.source.project_id, delivery_id: delivery,
        },
        subject: { type: 'ticket', id: `jira:ticket:${config.source.cloud_id}:${subject.id}` },
        observed_at: observedAt, occurred_at: eventTime(body.timestamp),
        observation: { method: 'webhook', read_method: 'jira-admin-webhook', coverage: config.source.coverage },
        related: [],
        change: { field: 'links', before: created ? null : text, after: created ? text : null },
        evidence: {
          source_reference: {
            interface: 'Jira Cloud admin webhook', issue_id: subject.id, issue_key: subject.key,
            webhook_event: body.webhookEvent, link_id: link.id,
          },
          confidence_basis: 'signed Jira delivery',
        },
      }
    })
    return { status: 204, notice: { native, observedAt, events } }
  }
  const respond = (res, status) => {
    res.writeHead(status, status >= 400 ? { Connection: 'close' } : {})
    res.end()
  }
  const safeDeliveryLabel = id => validDeliveryId(id, secret) ? id : '[invalid-or-missing]'
  const safeEventLabel = name => typeof name === 'string' && /^[a-zA-Z0-9:._-]{1,64}$/.test(name) ? name : '[invalid]'
  const receive = async (req, res) => {
    // Jira's signed admin webhook posts /webhooks/jira?triggeredByUser=<account id>.
    const requestPath = (req.url ?? '').split('?')[0]
    if (requestPath !== webhookPath) return respond(res, 404)
    if (req.method !== 'POST') return respond(res, 405)
    const signature = /^sha256=([a-f0-9]{64})$/i.exec(req.headers['x-hub-signature'] ?? '')
    if (!signature) return respond(res, 401)
    if (Number(req.headers['content-length']) > bodyLimit) return respond(res, 413)
    const hash = createHmac('sha256', key)
    const chunks = []
    let bytes = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length
      if (bytes > bodyLimit) return respond(res, 413)
      chunks.push(chunk)
      hash.update(chunk)
    }
    if (!timingSafeEqual(hash.digest(), Buffer.from(signature[1], 'hex'))) return respond(res, 401)

    const deliveryId = req.headers['x-atlassian-webhook-identifier']
    const safeId = safeDeliveryLabel(deliveryId)
    req._safeDeliveryId = safeId
    let body
    try {
      body = JSON.parse(decoder.decode(Buffer.concat(chunks)))
    } catch {
      console.error(`events: Jira webhook delivery ${safeId} refused (400): invalid JSON body`)
      return respond(res, 400)
    }
    const store = async notice => {
      const accepted = await withBusyRetry(() => journal.recordJiraDelivery(config.source.source_id, deliveryId, notice))
      const ignored = !accepted ? 'duplicate delivery' : !notice.events.length ? notice.reason ?? 'no tracked changes' : null
      if (ignored) console.error(`events: Jira webhook delivery ${safeId} ignored (204): ${ignored}`)
    }
    if (linkEvents.has(body?.webhookEvent)) {
      if (!validDeliveryId(deliveryId, secret)) {
        console.error('events: Jira webhook delivery [invalid-or-missing] refused (400): invalid delivery identifier')
        return respond(res, 400)
      }
      const outcome = await acceptLink(deliveryId, body)
      if (outcome.notice) await store(outcome.notice)
      else {
        const action = outcome.status >= 400 ? 'refused' : 'ignored'
        console.error(`events: Jira webhook delivery ${safeId} ${action} (${outcome.status}): ${outcome.reason}`)
      }
      return respond(res, outcome.status)
    }
    if (!acceptedEvents.has(body?.webhookEvent)) {
      console.error(`events: Jira webhook delivery ${safeId} ignored (204): unhandled webhookEvent ${safeEventLabel(body?.webhookEvent)}`)
      return respond(res, 204)
    }
    const issue = scopedIssue(config, body.issue)
    if (!issue) {
      console.error(`events: Jira webhook delivery ${safeId} refused (403): issue outside configured project or site`)
      return respond(res, 403)
    }
    // Jira uses this tenant-scoped identifier unchanged on retry.
    if (!validDeliveryId(deliveryId, secret)) {
      console.error('events: Jira webhook delivery [invalid-or-missing] refused (400): invalid delivery identifier')
      return respond(res, 400)
    }
    const notice = await prepareJiraDelivery(config, token, issue, body, deliveryId, new Date().toISOString(), secret)
    await store(notice)
    respond(res, 204)
  }
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
    void receive(req, res).catch(error => {
      const reason = isJournalBusyError(error) ? 'journal is busy or locked'
        : error.name === 'AbortError' ? 'webhook shutting down'
        : describeJournalFault(error) ?? (error?.message === 'Jira Owner read unavailable' ? 'Jira Owner read unavailable' : 'webhook processing failed')
      console.error(`events: Jira webhook delivery ${req._safeDeliveryId ?? '[unknown]'} refused (503): ${reason}`)
      if (!res.destroyed && !res.headersSent) respond(res, 503)
    })
  })
  // Bound concurrent input buffers when the loopback endpoint is proxied.
  server.maxConnections = 32
  server.setTimeout(10000, socket => socket.destroy())
  server.listen(port, host)
  try {
    await once(server, 'listening')
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new JiraWebhookConfigurationError(`Jira webhook port ${port} is already in use`)
    throw error
  }
  return {
    url: `http://${host}:${server.address().port}${webhookPath}`,
    close: () => new Promise(resolve => {
      shutdown.abort()
      server.close(resolve)
      server.closeAllConnections()
    }),
  }
}
