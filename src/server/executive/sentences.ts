import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { ExecutiveReport, ReportInitiative } from '../../shared/executiveReport'
import type { ViewScope } from '../../shared/executiveViews'
import { acquireLock } from '../infra/lock'
import { projectView } from './projectView'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const response = z.object({ sentence: z.string(), ids: z.array(z.string()).nonempty() }).strict()
const pending = new Map<string, Promise<void>>()

// Only send short display text. Omit links, markup, identifiers resembling tokens and contact details.
function safeTitle(title: string) {
  return /^[\p{L} ][\p{L}\p{N} ,'-]{0,79}$/u.test(title) && !/\S{20}|password|token|secret|credential|api key/i.test(title)
    ? title : undefined
}

function evidence(group: ReportInitiative, scope: ViewScope) {
  const { counts, latest, previous, historyIncomplete } = group.metrics
  const tasks = group.epics.flatMap(epic => epic.tasks)
  const recent = new Set(group.metrics.days.slice(7).flatMap(day => day.taskIds))
  const facts: { sentence: string; ids: string[] }[] = []
  function fact(count: number, sentence: string, matches: string[]) {
    if (!count) return
    // Shallow reports cite only visible rollups. Never send child identities to fill a gap.
    const ids = scope.depth === 'initiative' ? [group.id] : matches
    if (ids.length) facts.push({ sentence, ids: ids.sort() })
  }
  const values = { ...counts, ...(scope.trend && !historyIncomplete && { doneThisWeek: latest, doneLastWeek: previous }) }
  if (scope.trend && !historyIncomplete) {
    const prior = new Set(group.metrics.days.slice(0, 7).flatMap(day => day.taskIds))
    if (latest || previous) {
      const comparison = latest === previous ? 'unchanged from' : latest > previous ? 'up from' : 'down from'
      fact(latest + previous, 'The team completed {doneThisWeek} task' + (latest === 1 ? '' : 's') +
        ' in the past week, ' + comparison + ' {doneLastWeek} the week before.',
      scope.depth === 'epic' ? group.epics.filter(e => e.metrics.latest || e.metrics.previous).map(e => e.id)
        : tasks.filter(t => recent.has(t.id) || prior.has(t.id)).map(t => t.id))
    }
    fact(latest, 'The team completed {doneThisWeek} task' + (latest === 1 ? '' : 's') + ' in the past week.',
      scope.depth === 'epic' ? group.epics.filter(e => e.metrics.latest).map(e => e.id)
        : tasks.filter(t => recent.has(t.id)).map(t => t.id))
  }
  for (const [bucket, label] of Object.entries({
    review: 'in review', inProgress: 'in progress', notStarted: 'yet to start', done: 'complete',
  }) as [keyof typeof counts, string][]) {
    const count = counts[bucket]
    fact(count, '{' + bucket + '} ' + (count === 1 ? 'task is ' : 'tasks are ') + label + '.',
      scope.depth === 'epic' ? group.epics.filter(e => e.metrics.counts[bucket]).map(e => e.id)
        : tasks.filter(t => t.bucket === bucket).map(t => t.id))
  }
  const items = scope.depth === 'initiative' ? [{ id: group.id, title: group.name }]
    : scope.depth === 'epic' ? group.epics : tasks
  // A few examples give editorial context. Counts still cite every contributing ID.
  const examples = new Set(facts.flatMap(fact => fact.ids.slice(0, 2)))
  return { facts, values, items: items.filter(item => examples.has(item.id))
    .map(({ id, title }) => ({ id, title: safeTitle(title) })).sort((a, b) => a.id.localeCompare(b.id)) }
}

type Evidence = ReturnType<typeof evidence>

// A blacklist cannot distinguish a supported statement from an invented approval.
// Permit a fact or a pair of facts joined in either order, with their exact supporting set.
function validateDraft(value: unknown, input: Evidence) {
  const parsed = response.safeParse(value)
  if (!parsed.success) return
  const { sentence, ids } = parsed.data
  const support = new Set<string>()
  const clauses = sentence.split(', and ')
  if (clauses.length > 2 || sentence.split(/\s+/).length > 30) return
  for (const [index, clause] of clauses.entries()) {
    const fact = input.facts.find(item => {
      let text = item.sentence
      if (index) text = text.replace(/^The /, 'the ')
      return clause === (index === clauses.length - 1 ? text : text.slice(0, -1))
    })
    if (!fact || fact.ids.every(id => support.has(id))) return
    fact.ids.forEach(id => support.add(id))
  }
  if (ids.length !== support.size || !ids.every(id => support.delete(id))) return
  return { sentence: sentence.replace(/\{(\w+)\}/g, (_, key: keyof Evidence['values']) => String(input.values[key])), ids }
}

function generate(command: string, input: Evidence) {
  return new Promise<unknown>(resolve => {
    const child = execFile(command, [], {
      cwd: '/', env: {}, timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      if (error) return resolve(undefined)
      try { resolve(JSON.parse(stdout)) } catch { resolve(undefined) }
    })
    child.stdin?.on('error', () => resolve(undefined))
    child.stdin?.end(JSON.stringify(input))
  })
}

async function read(path: string) {
  try { return JSON.parse(await readFile(path, 'utf8')) as unknown }
  catch { return undefined }
}

async function save(path: string, value: unknown) {
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 })
    await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
}

export const ownerText = z.string().trim().max(300).regex(/^[^.!?<>\r\n]+[.!?]$/)
  .refine(text => text.split(/\s+/).length <= 30)

export function sentenceFor(directory: string, partition: string, source: ExecutiveReport, scope: ViewScope, group: ReportInitiative) {
  const selected = scope.groups.find(row => row.id === group.id)!.epics
  const input = evidence(group, scope)
  const scopeIds = scope.depth === 'initiative' ? [group.id] : group.epics.flatMap(epic =>
    scope.depth === 'task' ? epic.tasks.map(task => task.id) : [epic.id])
  const membership = source.initiatives.find(item => item.id === group.id)!.epics
    .filter(epic => selected === 'all' || selected.includes(epic.id))
    .map(epic => [epic.id, epic.tasks.map(task => [task.id, task.bucket,
      scope.depth === 'task' && safeTitle(task.title)]).sort()]).sort()
  const scopeKey = hash([partition, group.id, selected === 'all' ? selected : [...selected].sort(), scope.depth,
    scope.trend])
  const revision = hash([scopeKey, source.registryRevision, membership, input, group.sentence])
  const ownerPath = join(directory, scopeKey + '.owner')
  const path = join(directory, revision)
  // Avoid searching the service account's PATH for a misconfigured executable.
  const executable = process.env.TINSTAR_EXECUTIVE_DRAFT_COMMAND?.trim()
  const command = executable && isAbsolute(executable) ? executable : undefined

  const override = z.object({ revision: z.string(), text: ownerText, observedAt: z.string() })
  async function apply(present: boolean) {
    const saved = override.safeParse(await read(ownerPath))
    // A later reversal of a status must not resurrect an expired manual override.
    if (saved.success && saved.data.revision !== revision && !source.stale && saved.data.observedAt <= source.observedAt) {
      // Don't delete a newer edit written while the projection was being read.
      const release = await acquireLock(ownerPath).catch(() => undefined)
      if (release) try {
        const current = override.safeParse(await read(ownerPath))
        if (current.success && current.data.revision === saved.data.revision) await rm(ownerPath, { force: true }).catch(() => {})
      } finally { await release() }
    }
    const edit = saved.success && saved.data.revision === revision ? saved.data.text : undefined
    const stored = command && await read(path + '.draft')
    const draft = command && validateDraft(stored, input)
    if (edit) {
      group.sentence = edit
      group.supportingIds = scopeIds
    } else if (draft) {
      group.sentence = draft.sentence
      group.supportingIds = draft.ids
    }
    if (present) group.supportingIds = []
    else {
      group.update = { revision, kind: edit ? 'owner' : draft ? 'draft' : 'computed' }
      if (scope.depth !== 'task' && !group.supportingIds.length) group.supportingIds = scopeIds
    }
    return !!command && !source.stale && !edit && !draft && input.facts.length > 0 && (stored === undefined || pending.has(path))
  }

  function draft(current: () => Promise<ExecutiveReport>) {
    if (!command || pending.has(path)) return
    const run = async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      // Exclusive creation remembers even failed attempts across restarts and racing refreshes.
      await writeFile(path + '.draft', 'null', { flag: 'wx', mode: 0o600 })
      const answer = await generate(command, input)
      if (!validateDraft(answer, input)) return
      const latest = await current()
      const visible = projectView(latest, scope, false).report.initiatives.find(row => row.id === group.id)
      if (!latest.stale && visible && sentenceFor(directory, partition, latest, scope, visible).revision === revision) {
        await save(path + '.draft', answer)
      }
    }
    pending.set(path, run().catch(() => {}).finally(() => pending.delete(path)))
  }

  return { revision, apply, draft, wait: () => pending.get(path),
    async edit(text: string) {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const release = await acquireLock(ownerPath)
      try { await save(ownerPath, { revision, text, observedAt: source.observedAt }) }
      finally { await release() }
    } }
}
