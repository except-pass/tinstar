import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { entityId, fleetInventory } from './firstmate.js'
import { readJiraIssue } from './jira.js'
import { retryJournalBusy } from './journal.js'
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
  let incomplete = false
  for (const task of await directories(archive)) {
    const spawns = await directories(join(archive, task)).catch(() => { incomplete = true; return [] })
    for (const spawn of spawns) {
      signal?.throwIfAborted()
      const started = epoch(spawnPattern.exec(spawn)?.[1])
      if (!Number.isFinite(started) || started > now) continue
      const path = join(archive, task, spawn)
      try {
        const manifest = await readJson(join(path, 'manifest.v1.json'))
        const captured = typeof manifest.captured_at === 'string' ? Date.parse(manifest.captured_at) : NaN
        if (manifest.schema !== 'firstmate-record-export-archive.v1' || manifest.complete !== true ||
          manifest.task !== task || manifest.spawn_gen !== spawn || !(captured >= started && captured <= now)) {
          throw new Error('unverified First Mate archive generation')
        }
        const meta = outcomeFields(await readText(join(path, 'meta')))
        if (meta?.spawn_gen !== spawn) throw new Error('archived First Mate metadata generation differs')
        if (meta.kind === 'secondmate' || meta.remote_host) {
          items.push({ task, spawn, excluded: true })
          continue
        }
        const status = manifest.files?.some(file => file.archive === 'status') ? await readText(join(path, 'status')) : ''
        const brief = manifest.files?.some(file => file.archive === 'brief') ? await readText(join(path, 'brief')) : null
        items.push({ task, spawn, started, captured, status, brief })
      } catch {
        incomplete = true
      }
    }
  }
  return { items, incomplete }
}

async function readOutcomes(home, now, signal) {
  const outcomes = new Map()
  let incomplete = false
  const directory = await readdir(home.outcomesDirectory, { withFileTypes: true })
  for (const file of directory) {
    if (!file.isFile() || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})\.(pending|reported|presented)$/.test(file.name)) continue
    signal?.throwIfAborted()
    const data = outcomeFields(await readText(join(home.outcomesDirectory, file.name)).catch(error => {
      if (error.code === 'ENOENT') return '' // native disclosure can rename the receipt between reads
      incomplete = true
      return ''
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
  return { outcomes, incomplete }
}

async function readLiveRecords(home, task, spawn) {
  try {
    const live = await realpath(join(home.recordExport, 'live'))
    const base = join(live, 'state', task)
    const meta = outcomeFields(await readText(`${base}.meta`))
    if (meta?.spawn_gen !== spawn) return {}
    const [brief, status] = await Promise.all([
      readText(`${base}.brief`).catch(() => null),
      readText(`${base}.status`).catch(() => ''),
    ])
    const after = outcomeFields(await readText(`${base}.meta`))
    return after?.spawn_gen === spawn ? { brief, status } : {}
  } catch { return {} }
}

function previousTerminalType(previous) {
  return previous?.terminalRevision === undefined ? null : previous.knownState?.state ?? previous.state?.state
}

function recoverLegacyOutcome(journal, sourceId, id, spawn, previous, reference, started, wall) {
  const type = previousTerminalType(previous)
  if (!type) return null
  const fact = journal.providerFact(sourceId, factId(id, `worker.${type}`, spawn))
  const acceptedReference = fact ? fact.evidence?.source_reference
    : !previous.conflict && previous.state?.state === type ? reference : null
  const at = Date.parse(fact ? fact.occurred_at : acceptedReference?.outcome_at)
  const witness = acceptedReference?.outcome_fingerprint
  return at >= started && at <= wall && (witness || type === 'cancelled')
    ? { type, at, witness: witness ?? String(at), cancellation: !witness } : null
}

function commit(journal, source, startedAt, observedAt, generatedAt, entries, partial, signal) {
  return retryJournalBusy(() => journal.recordProviderPoll(source, { startedAt, observedAt, generatedAt, entries,
    health: partial ? 'partial' : 'ok', reason: partial ?? null,
    counts: { observed: entries.length, unverified: partial ? 1 : 0 },
  }, (before, fields, { entry }) => {
    // A first verified Jira identity enriches this exact terminal outcome.
    // Keep the native revision and occurrence time; other same-revision
    // changes still go through the ordinary conflict check.
    const known = before?.knownState
    if (before?.conflict && !before.terminalOutcome && fields.terminalOutcome && fields.terminalOutcome.type === known?.state) {
      before = { ...before, conflict: false }
    }
    if (fields.terminalOutcome && fields.state?.jiraIssue && known?.state === fields.state.state && !known.jiraIssue) {
      before = { ...before, knownState: fields.state, conflict: false }
    }
    return { changes: entry.facts, ...preserveStateRevision(before, fields, entry.stateObservation) }
  }), { signal, tracker: journal?.busyTracker })
}

export function lifecycleObserver(home, mainMate, jira, token, { now = () => new Date(), readIssue = readJiraIssue } = {}) {
  const [workerSource, taskSource] = lifecycleSources(home)
  const { cloud_id: cloudId, project_id: projectId } = jira.source
  let lastLookup = ''
  return async (journal, signal) => {
    const startedAt = now().toISOString()
    const retryBusy = fn => retryJournalBusy(fn, { signal, tracker: journal?.busyTracker })
    const wall = Date.parse(startedAt)
    const lastFleet = (await retryBusy(() => journal.sources())).filter(source => [workerSource.source_id, taskSource.source_id].includes(source.source_id))
      .map(source => source.last_generated_at).filter(Boolean).sort().at(-1)
    let fleet, partial
    try {
      fleet = fleetInventory(await readText(home.snapshotFile), home.path)
      const age = wall - Date.parse(fleet.generated)
      if (!(age >= 0 && age < freshnessMs) || fleet.backlog?.present !== true || !Array.isArray(fleet.backlog.records)) throw new Error('stale fleet inventory')
      const taskIds = new Set(fleet.tasks.map(row => row.id))
      const backlogIds = new Set(fleet.backlog.records.map(row => row.id))
      if (taskIds.size !== fleet.tasks.length || backlogIds.size !== fleet.backlog.records.length ||
          [...taskIds, ...backlogIds].some(id => !recordName.test(id ?? ''))) throw new Error('ambiguous fleet inventory')
      if (lastFleet && new Date(fleet.generated).toISOString() < lastFleet) throw new Error('regressed fleet inventory')
    } catch {
      fleet = null
      partial = 'configured First Mate fleet inventory unavailable or incomplete'
    }
    let archives = [], outcomes = new Map(), exportAvailable = false
    try {
      const { items, incomplete } = await readArchives(home, wall, signal)
      archives = items
      exportAvailable = true
      if (incomplete) partial ??= 'some First Mate archive generations were unavailable or incomplete'
    } catch { partial ??= 'First Mate generation archive unavailable or incomplete' }
    try {
      const result = await readOutcomes(home, wall, signal)
      outcomes = result.outcomes
      if (result.incomplete) partial ??= 'some First Mate terminal outcome records were unavailable'
    } catch { partial ??= 'First Mate terminal outcome records unavailable' }
    if (signal?.aborted) return
    const backlog = new Map((fleet?.backlog.records ?? []).map(row => [row.id, row]))
    const excluded = new Set(archives.filter(item => item.excluded).map(item => `${item.task}/${item.spawn}`))
    const workers = new Map(archives.filter(item => !item.excluded).map(item => [`${item.task}/${item.spawn}`, item]))
    const generated = fleet && Date.parse(fleet.generated)
    for (const row of fleet?.tasks ?? []) {
      if (!spawnPattern.test(row.spawn_gen ?? '')) continue
      const key = `${row.id}/${row.spawn_gen}`
      if (row.kind === 'secondmate' || row.remote !== null) {
        excluded.add(key)
        workers.delete(key)
      }
      if (excluded.has(key)) continue
      const started = epoch(spawnPattern.exec(row.spawn_gen)[1])
      if (started > wall || row.endpoint?.exists !== true) continue
      workers.set(key, { ...workers.get(key), task: row.id, spawn: row.spawn_gen, started, row })
    }
    let unresolvedEligibility = false
    for (const key of outcomes.keys()) {
      if (excluded.has(key) || workers.has(key)) continue
      const [task, spawn] = key.split('/')
      const previous = await retryBusy(() => journal.providerFields(workerSource.source_id, entityId('worker', home.id, task, spawn)))
      if (previous) workers.set(key, { task, spawn, started: epoch(spawnPattern.exec(spawn)[1]), previous })
      else unresolvedEligibility = true
    }
    for (const { reference, previous } of await retryBusy(() => journal.recentTerminalWorkers(workerSource.source_id, wall - freshnessMs, wall))) {
      const { task_id: task, spawn_gen: spawn } = reference ?? {}
      if (!recordName.test(task ?? '') || !spawnPattern.test(spawn ?? '')) continue
      const key = `${task}/${spawn}`
      if (excluded.has(key) || workers.has(key)) continue
      const started = epoch(spawnPattern.exec(spawn)?.[1])
      const id = entityId('worker', home.id, task, spawn)
      const outcome = previous.terminalOutcome ??
        await retryBusy(() => recoverLegacyOutcome(journal, workerSource.source_id, id, spawn, previous, reference, started, wall))
      if (!outcome) partial ??= 'some legacy worker outcomes could not be verified'
      if (outcome?.at > wall - freshnessMs) workers.set(key, {
        task, spawn, started, previous, reference, retainedOutcome: outcome, retainedUntil: outcome.at + freshnessMs,
      })
    }
    const issueReads = new Map()
    for (const item of workers.values()) {
      const { row, spawn, task } = item
      item.previous ??= await retryBusy(() => journal.providerFields(workerSource.source_id, entityId('worker', home.id, task, spawn)))
      const saved = item.previous?.nativeBinding
      item.binding = saved?.cloudId === cloudId && saved?.projectId === projectId ? saved : null
      const live = row && exportAvailable ? await readLiveRecords(home, task, spawn) : {}
      item.status ??= live.status ?? ''
      const keys = new Set([saved?.cardKey, item.previous?.declaredCardKey, ...[item.brief, live.brief].map(brief =>
        brief == null ? null : declaredCard({ body_lines: brief.split(/\r?\n/) }))].filter(Boolean))
      if (keys.size > 1) partial ??= 'conflicting Jira declarations for a First Mate generation'
      const declaredKey = keys.size === 1 ? [...keys][0] : null
      item.declaredCardKey = item.previous?.declaredCardKey ?? (declaredKey && !saved ? declaredKey : undefined)
      item.cardKey = item.binding?.cardKey ?? declaredKey
      const taskRow = backlog.get(row?.backlog?.id ?? task)
      const backlogKey = declaredCard(taskRow)
      const joinedLines = row?.backlog?.body_lines
      const joinedHasDeclaration = Array.isArray(joinedLines) && joinedLines.some(line => /^\s*card\s*:/.test(line))
      item.alertKey = row && (!joinedHasDeclaration || declaredCard(row.backlog) === backlogKey) ? backlogKey : null
    }
    const unresolved = [...new Set([...workers.values()].flatMap(item =>
      [item.binding ? null : item.cardKey, item.alertKey === item.binding?.cardKey ? null : item.alertKey]).filter(Boolean))].sort()
    const after = Math.max(0, unresolved.findIndex(key => key > lastLookup))
    const lookups = [...unresolved.slice(after), ...unresolved.slice(0, after)].slice(0, 32)
    const timeout = AbortSignal.timeout(8000)
    const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    for (let offset = 0; offset < lookups.length && !readSignal.aborted; offset += 8) {
      const batch = lookups.slice(offset, offset + 8)
      lastLookup = batch.at(-1)
      await Promise.all(batch.map(async key => {
        try { issueReads.set(key, await readIssue(jira, token, key, { signal: readSignal })) }
        catch { issueReads.set(key, { kind: 'transient' }) }
      }))
    }
    const entries = [], tasks = []
    const observedAt = now().toISOString()
    const observed = Date.parse(observedAt)
    for (const [key, item] of workers) {
      if (signal?.aborted) return
      if (item.retainedUntil <= observed) continue
      const { task, spawn, started, row, captured, previous, cardKey } = item
      const id = entityId('worker', home.id, task, spawn)
      const issue = cardKey ? item.binding ? { kind: 'tsw', id: item.binding.issueId } : issueReads.get(cardKey) : null
      const candidateId = issue?.kind === 'tsw' ? `jira:ticket:${cloudId}:${issue.id}` : null
      const savedBinding = previous?.nativeBinding
      const legacyEvidence = previous && (!savedBinding?.cloudId || previous.terminalRevision !== undefined && !previous.terminalOutcome)
        ? item.reference ?? await retryBusy(() => journal.providerEvidence(workerSource.source_id, id)?.source_reference) : null
      const savedId = savedBinding?.cloudId ? `jira:ticket:${savedBinding.cloudId}:${savedBinding.issueId}`
        : previous?.legacyJiraIssue ?? previous?.knownState?.jiraIssue ?? previous?.state?.jiraIssue ?? legacyEvidence?.jira_issue_id
      const cardId = candidateId && (!savedId || savedId === candidateId) &&
        (!savedBinding || savedBinding.issueId === issue.id) ? candidateId : null
      const alertIssue = item.alertKey === cardKey && issue ? issue : issueReads.get(item.alertKey)
      const invalid = row && (!item.alertKey || (cardKey && item.alertKey !== cardKey) ||
        ['foreign', 'not-found', 'unreadable'].includes(alertIssue?.kind))
      if (!cardId) partial ??= 'some worker Jira links could not be verified'
      const sourceReference = { home_id: home.id, fm_home: home.path, task_id: task, spawn_gen: spawn,
        ...(cardId ? { jira_issue_id: cardId } : {}), ...(captured ? { archive_captured_at: new Date(captured).toISOString() } : {}),
        ...(fleet ? { fleet_generated_at: fleet.generated } : {}) }
      const related = cardId ? [{ relation: 'jira-work', subject: { type: 'ticket', id: cardId } }] : []
      const facts = []
      const add = (type, witness, at, state, basis, reference) => facts.push({ event_id: factId(id, type, witness), event_type: type,
        occurred_at: new Date(at).toISOString(), change: { after: { state } }, label: basis,
        evidence: { source_reference: { ...sourceReference, ...reference }, confidence_basis: basis } })
      if (cardId) add('worker.spawned', spawn, started, 'spawned', 'native worker incarnation')
      const terminalRecords = [...(outcomes.get(key)?.values() ?? [])]
      const recordedStatus = statusRecords(item.status, started, wall)
      const recordedCancellation = captured && recordedStatus.findLast(event => event.type === 'cancelled')
      const terminalTypes = new Set(terminalRecords.map(record => record.type))
      if (recordedCancellation) terminalTypes.add('cancelled')
      const observedOutcome = terminalTypes.size === 1 ? terminalRecords.toSorted((a, b) => a.at - b.at ||
        a.witness.localeCompare(b.witness))[0] ?? recordedCancellation : null
      const previousType = previousTerminalType(previous)
      const terminalOutcome = previous?.terminalOutcome ?? item.retainedOutcome ??
        await retryBusy(() => recoverLegacyOutcome(journal, workerSource.source_id, id, spawn, previous, legacyEvidence, started, wall)) ??
        (observedOutcome && (!previousType || previousType === observedOutcome.type)
          ? { ...observedOutcome, cancellation: observedOutcome === recordedCancellation } : null)
      const terminalType = terminalOutcome?.type
      if (terminalTypes.size > 1 || terminalType && [...terminalTypes].some(type => type !== terminalType)) {
        partial ??= 'conflicting terminal records for a First Mate generation'
      }
      for (const event of recordedStatus.filter(event => event.type === 'waiting')) {
        if (cardId) add('worker.waiting', event.witness, event.at, 'waiting', 'native worker status record')
      }
      const outcomeReference = terminalOutcome?.cancellation ? {} : { outcome_fingerprint: terminalOutcome?.witness }
      if (cardId && terminalOutcome) add(`worker.${terminalOutcome.type}`, spawn, terminalOutcome.at, terminalOutcome.type,
        terminalOutcome.cancellation ? 'committed cancellation status record' : 'native terminal outcome record', outcomeReference)
      const current = row?.current_state
      const usable = current?.freshness === 'fresh' && ['run-step', 'pane'].includes(current.source) &&
        Date.parse(current.observed_at) === generated && generated + freshnessMs > observed && workerState.has(current.state)
      const terminalRevision = previous?.terminalRevision ?? (terminalOutcome
        ? Math.max(terminalOutcome.at, captured ?? 0, (previous?.revision ?? 0) + 1) : undefined)
      const state = terminalTypes.size || terminalRevision !== undefined ? terminalType ?? null : usable ? current.state : null
      const revision = terminalRevision ?? (usable ? generated : undefined)
      const value = state && (!savedId || cardId) ? { state, ...(cardId ? { jiraIssue: cardId } : {}) } : null
      if (!state) partial ??= 'some worker state could not be verified'
      const gaps = [
        ...(!cardId ? ['generation-bound Jira link unavailable'] : []),
        ...(terminalType === 'finished' ? ['generation-bound backlog closure unavailable'] : []),
      ]
      for (const reason of gaps) {
        partial ??= reason
        add('worker.coverage.gap', reason, wall, 'unverified', reason)
      }
      if (invalid) {
        const reason = !item.alertKey ? 'missing or malformed card declaration' : 'Jira link could not be confirmed for this worker generation'
        add('worker.link.unverified', reason + (item.alertKey ?? ''), wall, 'unverified', reason)
        for (const mate of new Set([home.mate, mainMate])) {
          const event_id = factId(id, 'worker.link.notice', `${mate}:${reason}:${item.alertKey ?? ''}`)
          const topic = `inbox.mate.${mate}`
          const body = `Tin Star could not verify the Jira work link for ${home.id}/${task} at worker generation ${spawn}. ${reason}. Review the recorded link before further work.`
          facts.push({ event_id, event_type: 'worker.link.notice', label: reason, change: { after: { state: 'unverified' } },
            inboxDelivery: { schema: 'tinstar.inbox.v1', event_id, topic, body } })
        }
      }
      entries.push({ id, startedAt, observedAt, related, facts, fields: {
        nativeBinding: cardId ? { cardKey, issueId: issue.id, cloudId, projectId } : savedBinding,
        legacyJiraIssue: !cardId && !savedBinding?.cloudId ? savedId : undefined,
        declaredCardKey: item.declaredCardKey, state: value, revision, terminalRevision, terminalOutcome,
      },
        evidence: { source_reference: terminalOutcome ? { ...sourceReference, ...outcomeReference,
          outcome_at: new Date(terminalOutcome.at).toISOString() } : sourceReference,
        confidence_basis: 'exact First Mate worker generation' },
        ...(row || terminalOutcome || state !== (previous?.state?.state ?? null) ? { stateObservation: { topic: `tinstar.state.firstmate.worker.${subjectToken(id)}`,
          state: value, revision,
          freshUntil: new Date(Math.min(observed + lifecycleInterval * 3000, item.retainedUntil ?? Infinity,
            usable && terminalRevision === undefined ? generated + freshnessMs : Infinity)).toISOString() } } : {}) })
    }
    const taskRows = new Set([...workers.values()].filter(item => item.retainedUntil === undefined)
      .map(({ task, row }) => backlog.get(row?.backlog?.id ?? task)).filter(Boolean))
    for (const taskRow of taskRows) {
      const taskId = entityId('task', home.id, taskRow.id)
      const freshBacklog = generated + freshnessMs > observed
      const taskState = freshBacklog && typeof taskRow.state === 'string' ? { state: taskRow.state } : null
      tasks.push({ id: taskId, startedAt, observedAt, related: [], facts: [], fields: { state: taskState, revision: generated },
        evidence: { source_reference: { home_id: home.id, fm_home: home.path, task_id: taskRow.id,
          fleet_generated_at: fleet.generated, closed_on: taskRow.completion?.date },
        confidence_basis: 'First Mate backlog state' },
        stateObservation: { topic: `tinstar.state.firstmate.task.${subjectToken(taskId)}`, state: taskState, revision: generated,
          freshUntil: new Date(Math.min(observed + lifecycleInterval * 3000, freshBacklog ? generated + freshnessMs : Infinity)).toISOString() } })
    }
    const generatedAt = generated === null ? null : new Date(generated).toISOString()
    const workerPartial = unresolvedEligibility
      ? [partial, 'terminal receipts with unverified worker eligibility'].filter(Boolean).join(', ') : partial
    // The fleet generation orders task snapshots. Archive generations and
    // terminal receipts have their own independent native ordering.
    const workerOk = await commit(journal, workerSource, startedAt, observedAt, null, entries, workerPartial, signal)
    const taskOk = await commit(journal, taskSource, startedAt, observedAt, generatedAt, tasks, partial, signal)
    return workerOk && taskOk
  }
}
