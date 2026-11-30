import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { entityId, fleetInventory } from './firstmate.js'
import { readJiraIssue } from './jira.js'
import { preserveStateRevision, subjectToken } from './state.js'

export const lifecycleInterval = 20
const freshnessMs = 5 * 60_000
const recordName = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/
const mateName = /^[a-zA-Z0-9_-]+$/
const spawnPattern = /^s([1-9]\d{8,12})\.\d+\.\d+$/
const cardLine = /^card: ([A-Z][A-Z0-9_]+-[1-9]\d*)$/
const terminal = new Map([['done', 'finished'], ['failed', 'failed'], ['canceled', 'cancelled'], ['cancelled', 'cancelled']])
const workerState = new Set(['working', 'running', 'executing', 'idle', 'parked', 'waiting', 'needs-decision', 'blocked', 'paused'])

export function lifecycleConfig(raw, jira) {
  if (raw === undefined) return null
  const { mainMate, homes } = raw ?? {}
  if (!jira || typeof mainMate !== 'string' || !mateName.test(mainMate) || !Array.isArray(homes) || !homes.length ||
      homes.some(home => !mateName.test(home?.id ?? '') || !mateName.test(home?.mate ?? '') ||
        ![home.path, home.snapshotFile, home.recordExport, home.outcomesDirectory].every(value => typeof value === 'string' && isAbsolute(value)) ||
        home.mode !== undefined && !['live', 'fixture'].includes(home.mode)) ||
      new Set(homes.map(home => home.id)).size !== homes.length || new Set(homes.map(home => home.path)).size !== homes.length) {
    throw new Error('firstmateLifecycle needs Jira, a Main mate token and distinct homes with snapshot, record export and terminal outcome paths')
  }
  return { mainMate, homes }
}

export function lifecycleSources(home) {
  return ['worker', 'task'].map(type => ({ source_id: entityId('home', home.id, `${type}-lifecycle`),
    provider: 'firstmate', type, mode: home.mode ?? 'live', home_id: home.id, home_path: home.path,
    coverage: 'configured authoritative fleet inventory, record export and outcome receipts',
    command: 'First Mate fleet snapshot and read-only native records' }))
}

function factId(id, kind, witness) {
  return 'event:lifecycle-' + createHash('sha256').update(JSON.stringify([id, kind, witness])).digest('hex')
}

function outcomeFields(input) {
  const fields = Object.create(null)
  for (const line of input.split(/\r?\n/)) {
    const position = line.indexOf('=')
    if (position < 0) continue
    const field = line.slice(0, position)
    if (Object.hasOwn(fields, field)) return null
    fields[field] = line.slice(position + 1)
  }
  return fields
}

const readText = path => readFile(path, 'utf8')
const readJson = async path => JSON.parse(await readText(path))
const epoch = text => /^\d{9,12}$/.test(text ?? '') ? Number(text) * 1000 : NaN

function declaredCard(row) {
  if (!Array.isArray(row?.body_lines)) return null
  const declarations = row.body_lines.filter(line => typeof line === 'string' && /^\s*card\s*:/.test(line))
  return declarations.length === 1 ? cardLine.exec(row.body_lines[0])?.[1] ?? null : null
}

function statusRecords(text, started, now) {
  const records = []
  for (const line of text.split('\n').slice(0, -1)) {
    const match = /^(waiting|canceled|cancelled)\s+\[at=(\d+)\].*?:/.exec(line)
    if (!match) continue
    const at = epoch(match[2])
    if (at >= started && at <= now) records.push({ type: match[1] === 'waiting' ? 'waiting' : 'cancelled', at, witness: String(at) })
  }
  return records
}

async function readArchives(home, now, signal) {
  const marker = await readJson(join(home.recordExport, '.firstmate-record-export-root.v1.json'))
  if (marker.schema !== 'firstmate-record-export-root.v1' || marker.home !== home.path) throw new Error('record export home mismatch')
  const items = []
  const archive = join(home.recordExport, 'archive')
  const directories = async path => (await readdir(path, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT' && path === archive) return []
    throw error
  })).filter(entry => entry.isDirectory() && recordName.test(entry.name)).map(entry => entry.name)
  for (const task of await directories(archive)) {
    for (const spawn of await directories(join(archive, task))) {
      signal?.throwIfAborted()
      const started = epoch(spawnPattern.exec(spawn)?.[1])
      if (!Number.isFinite(started) || started > now) continue
      const path = join(archive, task, spawn)
      const manifest = await readJson(join(path, 'manifest.v1.json'))
      const captured = Date.parse(manifest.captured_at)
      if (manifest.schema !== 'firstmate-record-export-archive.v1' || manifest.complete !== true ||
          manifest.task !== task || manifest.spawn_gen !== spawn || !(captured >= started && captured <= now)) {
        throw new Error('unverified First Mate archive generation')
      }
      const meta = outcomeFields(await readText(join(path, 'meta')))
      if (meta?.spawn_gen !== spawn) throw new Error('archived First Mate metadata generation differs')
      if (meta.kind === 'secondmate' || meta.remote_host) continue
      const status = manifest.files?.some(file => file.archive === 'status') ? await readText(join(path, 'status')) : ''
      items.push({ task, spawn, started, captured, status })
    }
  }
  return items
}

async function readOutcomes(home, now, signal) {
  const outcomes = new Map()
  const directory = await readdir(home.outcomesDirectory, { withFileTypes: true })
  for (const file of directory) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.(pending|reported|presented)$/.test(file.name)) continue
    signal?.throwIfAborted()
    const data = outcomeFields(await readText(join(home.outcomesDirectory, file.name)).catch(error => {
      if (error.code === 'ENOENT') return '' // native disclosure can rename the receipt between reads
      throw error
    }))
    if (data?.schema !== 'fm-terminal-outcome.v1' || !recordName.test(data?.task_id ?? '') ||
        !spawnPattern.test(data?.incarnation ?? '') || file.name.split('.')[0] !== data?.fingerprint) continue
    const at = epoch(data.created_epoch)
    if (!(at >= epoch(spawnPattern.exec(data.incarnation)[1]) && at <= now) || !terminal.has(data.state)) continue
    const key = `${data.task_id}/${data.incarnation}`
    const records = outcomes.get(key) ?? new Map()
    records.set(data.fingerprint, { type: terminal.get(data.state), at, witness: data.fingerprint })
    outcomes.set(key, records)
  }
  return outcomes
}

async function readLiveStatus(home, task, spawn) {
  try {
    const live = await realpath(join(home.recordExport, 'live'))
    const base = join(live, 'state', task)
    const meta = outcomeFields(await readText(`${base}.meta`))
    return meta?.spawn_gen === spawn ? await readText(`${base}.status`) : ''
  } catch { return '' }
}

function commit(journal, source, startedAt, observedAt, generatedAt, entries, partial) {
  return journal.recordProviderPoll(source, { startedAt, observedAt, generatedAt, entries,
    health: partial ? 'partial' : 'ok', reason: partial ?? null,
    counts: { observed: entries.length, unverified: partial ? 1 : 0 },
  }, (before, fields, { entry }) => ({ changes: entry.facts, ...preserveStateRevision(before, fields, entry.stateObservation) }))
}

export function lifecycleObserver(home, mainMate, jira, token, { now = () => new Date(), readIssue = readJiraIssue } = {}) {
  const [workerSource, taskSource] = lifecycleSources(home)
  return async (journal, signal) => {
    const startedAt = now().toISOString()
    const wall = Date.parse(startedAt)
    let fleet, partial
    try {
      fleet = fleetInventory(await readText(home.snapshotFile), home.path)
      const age = wall - Date.parse(fleet.generated)
      if (!(age >= 0 && age < freshnessMs) || fleet.backlog?.present !== true || !Array.isArray(fleet.backlog.records)) throw new Error('stale fleet inventory')
      const taskIds = new Set(fleet.tasks.map(row => row.id))
      const backlogIds = new Set(fleet.backlog.records.map(row => row.id))
      if (taskIds.size !== fleet.tasks.length || backlogIds.size !== fleet.backlog.records.length ||
          [...taskIds, ...backlogIds].some(id => !recordName.test(id ?? ''))) throw new Error('ambiguous fleet inventory')
    } catch {
      fleet = null
      partial = 'configured First Mate fleet inventory unavailable or incomplete'
    }
    let archives = [], outcomes = new Map(), exportAvailable = false
    try {
      archives = await readArchives(home, wall, signal)
      exportAvailable = true
    } catch { partial ??= 'First Mate generation archive unavailable or incomplete' }
    try { outcomes = await readOutcomes(home, wall, signal) } catch { partial ??= 'First Mate terminal outcome records unavailable' }
    if (signal?.aborted) return
    const backlog = new Map((fleet?.backlog.records ?? []).map(row => [row.id, row]))
    const workers = new Map(archives.map(item => [`${item.task}/${item.spawn}`, item]))
    const generated = fleet && Date.parse(fleet.generated)
    for (const row of fleet?.tasks ?? []) {
      if (row.kind === 'secondmate' || row.remote !== null || !spawnPattern.test(row.spawn_gen ?? '')) continue
      const key = `${row.id}/${row.spawn_gen}`
      const started = epoch(spawnPattern.exec(row.spawn_gen)[1])
      if (started > wall || row.endpoint?.exists !== true) continue
      workers.set(key, { ...workers.get(key), task: row.id, spawn: row.spawn_gen, started, row })
    }
    const latestByTask = new Map()
    for (const item of workers.values()) {
      const previous = latestByTask.get(item.task)
      if (previous?.started === item.started) latestByTask.set(item.task, { started: item.started, spawn: null })
      else if (!previous || previous.started < item.started) latestByTask.set(item.task, item)
    }
    const issueReads = new Map()
    for (const item of workers.values()) {
      const { row, spawn, task } = item
      const id = entityId('worker', home.id, task, spawn)
      item.previous = journal.providerFields(workerSource.source_id, id)
      item.taskRow = backlog.get(row?.backlog?.id ?? task)
      item.current = !!row || latestByTask.get(task)?.spawn === spawn && item.taskRow?.state === 'done'
      const declaration = item.current ? declaredCard(item.taskRow) : item.previous?.cardKey
      const published = row?.backlog?.body_lines
      item.cardKey = Array.isArray(published) && published.some(line => /^\s*card\s*:/.test(line)) &&
        declaredCard(row.backlog) !== declaration ? null : declaration
      if (item.cardKey && item.previous?.cardKey === item.cardKey && typeof item.previous.jiraIssue === 'string') {
        issueReads.set(item.cardKey, { kind: 'tsw', id: item.previous.jiraIssue })
      }
    }
    const unresolved = [...new Set([...workers.values()].map(item => item.cardKey).filter(key => key && !issueReads.has(key)))]
    const timeout = AbortSignal.timeout(8000)
    const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    for (let offset = 0; offset < unresolved.length && !readSignal.aborted; offset += 8) {
      await Promise.all(unresolved.slice(offset, offset + 8).map(async key => {
        issueReads.set(key, await readIssue(jira, token, key, { signal: readSignal }))
      }))
    }
    const entries = [], tasks = []
    const observedAt = now().toISOString()
    const observed = Date.parse(observedAt)
    for (const [key, item] of workers) {
      if (signal?.aborted) return
      const { task, spawn, started, row, captured, previous, taskRow, current: currentGeneration, cardKey } = item
      const id = entityId('worker', home.id, task, spawn)
      const issue = cardKey ? issueReads.get(cardKey) : null
      const cardId = issue?.kind === 'tsw' ? `jira:ticket:${jira.source.cloud_id}:${issue.id}` : null
      const invalid = currentGeneration && (!cardKey || issue?.kind === 'foreign' || issue?.kind === 'not-found' || issue?.kind === 'unreadable')
      if (!cardId) partial ??= 'some worker Jira links could not be verified'
      const sourceReference = { home_id: home.id, fm_home: home.path, task_id: task, spawn_gen: spawn,
        ...(cardId ? { jira_issue_id: cardId } : {}), ...(captured ? { archive_captured_at: new Date(captured).toISOString() } : {}),
        ...(fleet ? { fleet_generated_at: fleet.generated } : {}) }
      const related = cardId ? [{ relation: 'jira-work', subject: { type: 'ticket', id: cardId } }] : []
      const facts = []
      const add = (type, witness, at, state, basis, reference) => facts.push({ event_id: factId(id, type, witness), event_type: type,
        occurred_at: new Date(at).toISOString(), change: { after: { state } }, label: basis,
        evidence: { source_reference: { ...sourceReference, ...reference }, confidence_basis: basis } })
      // Both an active worker and a committed retirement archive establish that
      // this exact generation existed. A disappeared inventory row does not.
      if (cardId) add('worker.spawned', spawn, started, 'spawned', 'native worker incarnation')
      const status = item.status ?? (row && exportAvailable ? await readLiveStatus(home, task, spawn) : '')
      const terminalRecords = [...(outcomes.get(key)?.values() ?? [])]
      const recordedStatus = statusRecords(status, started, wall)
      const recordedCancellation = captured && recordedStatus.findLast(event => event.type === 'cancelled')
      const terminalTypes = new Set(terminalRecords.map(record => record.type))
      if (recordedCancellation) terminalTypes.add('cancelled')
      const terminalFact = terminalTypes.size === 1 ? terminalRecords.toSorted((a, b) => a.at - b.at ||
        a.witness.localeCompare(b.witness))[0] ?? recordedCancellation : null
      if (terminalTypes.size > 1) partial ??= 'conflicting terminal records for a First Mate generation'
      for (const event of recordedStatus.filter(event => event.type === 'waiting')) {
        if (cardId) add('worker.waiting', event.witness, event.at, 'waiting', 'native worker status record')
      }
      const outcomeReference = terminalFact === recordedCancellation ? {} : { outcome_fingerprint: terminalFact?.witness }
      if (cardId && terminalFact) add(`worker.${terminalFact.type}`, spawn, terminalFact.at, terminalFact.type,
        terminalFact === recordedCancellation ? 'committed cancellation status record' : 'native terminal outcome record', outcomeReference)
      const current = row?.current_state
      const usable = current?.freshness === 'fresh' && ['run-step', 'pane'].includes(current.source) &&
        Date.parse(current.observed_at) === generated && generated + freshnessMs > observed && workerState.has(current.state)
      const state = terminalTypes.size ? terminalFact?.type ?? null : usable ? current.state : null
      const revision = terminalFact ? Math.max(terminalFact.at, captured ?? 0) : usable ? generated : undefined
      const value = state ? { state, ...(cardId ? { jiraIssue: cardId } : {}) } : null
      if (!state) partial ??= 'some worker state could not be verified'
      if (cardId && state === 'waiting' && previous?.state?.state !== 'waiting' && !facts.some(fact => fact.event_type === 'worker.waiting')) {
        add('worker.waiting', current.observed_at, Date.parse(current.observed_at), state, 'fresh worker state')
      }
      if (invalid) {
        const reason = !cardKey ? 'missing or malformed card declaration' : 'Jira link could not be confirmed in the enrolled project'
        add('worker.link.unverified', reason + (cardKey ?? ''), wall, 'unverified', reason)
        for (const mate of new Set([home.mate, mainMate])) {
          const event_id = factId(id, 'worker.link.notice', `${mate}:${reason}:${cardKey ?? ''}`)
          const topic = `inbox.mate.${mate}`
          const body = `Tin Star could not verify the Jira work link for ${home.id}/${task} at worker generation ${spawn}. ${reason}. Review the recorded link before further work.`
          facts.push({ event_id, event_type: 'worker.link.notice', label: reason, change: { after: { state: 'unverified' } },
            inboxDelivery: { schema: 'tinstar.inbox.v1', event_id, topic, body } })
        }
      }
      entries.push({ id, startedAt, observedAt, related, facts, fields: { cardKey, jiraIssue: cardId ? issue.id : null, state: value, revision },
        evidence: { source_reference: sourceReference, confidence_basis: 'exact First Mate worker generation' },
        ...(currentGeneration || state !== (previous?.state?.state ?? null) ? { stateObservation: { topic: `tinstar.state.firstmate.worker.${subjectToken(id)}`,
          state: value, revision,
          freshUntil: new Date(Math.min(observed + lifecycleInterval * 3000,
            usable && !terminalFact ? generated + freshnessMs : Infinity)).toISOString() } } : {}) })
      if (!taskRow || latestByTask.get(task)?.spawn !== spawn || !currentGeneration) continue
      const taskId = entityId('task', home.id, task)
      const freshBacklog = generated + freshnessMs > observed
      const closed = freshBacklog && cardId && taskRow.state === 'done' && captured && terminalFact?.type === 'finished'
      const taskState = freshBacklog && typeof taskRow.state === 'string' ? { state: taskRow.state } : null
      const taskFacts = closed ? [{ event_id: factId(taskId, 'task.completed', spawn), event_type: 'task.completed',
        label: 'authoritative backlog closed after successful worker outcome', change: { after: { state: 'done' } } }] : []
      tasks.push({ id: taskId, startedAt, observedAt, related, facts: taskFacts, fields: { state: taskState, revision: generated },
        evidence: { source_reference: { ...sourceReference, ...outcomeReference, closed_on: taskRow.completion?.date },
          confidence_basis: 'First Mate backlog state' },
        stateObservation: { topic: `tinstar.state.firstmate.task.${subjectToken(taskId)}`, state: taskState, revision: generated,
          freshUntil: new Date(Math.min(observed + lifecycleInterval * 3000, freshBacklog ? generated + freshnessMs : Infinity)).toISOString() } })
    }
    const generatedAt = generated === null ? null : new Date(generated).toISOString()
    const workerOk = commit(journal, workerSource, startedAt, observedAt, generatedAt, entries, partial)
    const taskOk = commit(journal, taskSource, startedAt, observedAt, generatedAt, tasks, partial)
    return workerOk && taskOk
  }
}
