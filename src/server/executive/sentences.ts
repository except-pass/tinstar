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

let queue = Promise.resolve()
const stages = { review: 'Review', inProgress: 'In Progress', notStarted: 'Not Started', done: 'Done' }
const priority = Object.keys(stages) as (keyof typeof stages)[]
const retryDue = (stored: unknown) => typeof stored === 'object' && stored !== null &&
  'retryAt' in stored && typeof stored.retryAt === 'number' && stored.retryAt <= Date.now()

function evidence(group: ReportInitiative, scope: ViewScope) {
  const { counts, latest, previous, historyIncomplete, days } = group.metrics
  const values = { ...counts, ...(scope.trend && !historyIncomplete && { doneThisWeek: latest, doneLastWeek: previous }) }
  const recent = new Set(days.slice(7).flatMap(day => day.taskIds))
  // Epics span stages. Keep their visible rollups instead of exposing child tasks.
  const ranked = scope.depth === 'epic'
    ? group.epics.map(({ id, title, metrics }) => ({
      rank: metrics.latest ? -1 : metrics.total ? priority.findIndex(key => metrics.counts[key]) : priority.length,
      item: { id, title, counts: metrics.counts },
    }))
    : group.epics.flatMap(epic => epic.tasks.map(({ id, title, bucket }) => ({
      rank: recent.has(id) ? -1 : priority.indexOf(bucket),
      item: { id, title, stage: stages[bucket], ...(recent.has(id) && { finishedThisWeek: true }) },
    })))
  const items = ranked.sort((a, b) => a.rank - b.rank || a.item.id.localeCompare(b.item.id))
    .slice(0, 60).map(row => row.item)
  return { initiative: group.name, values, items }
}

type Evidence = ReturnType<typeof evidence>

function validateDraft(value: unknown, input: Evidence) {
  const parsed = response.safeParse(value)
  if (!parsed.success) return
  const { sentence, ids } = parsed.data
  const cited = input.items.filter(item => ids.includes(item.id))
  if (cited.length !== ids.length || new Set(ids).size !== ids.length) return
  if (sentence.length > 300 || sentence.trim().split(/\s+/).length > 30 ||
      !/^[^.!?\r\n\u2028\u2029]+[.!?]$/u.test(sentence) || !sentence.slice(0, -1).trim()) return
  // Only the server supplies numbers. Check the prose separately from known placeholders.
  const prose = sentence.replace(/\{(\w+)\}/g, (token, key) => Object.hasOwn(input.values, key) ? ' ' : token)
  if (/[{}%\p{Nd}]/u.test(prose) ||
      /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|hundred|thousand|half|most|all\s+of|majority)\b/i.test(prose) ||
      /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(prose) ||
      /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|next\s+week)\b/i.test(prose) ||
      /\b(releas(?:e[ds]?|ing)|approv(?:al[s]?|e[ds]?|ing)|certif(?:ication[s]?|y|ies|ied|ying)|(?:go|goes|going|went|gone)[ -]+live|(?:is|are|now)\s+live)\b/i.test(prose)) return
  if (/\b(finished|completed?|done)\b/i.test(prose) &&
      !cited.some(item => 'stage' in item ? item.stage === 'Done' :
        item.counts.done > 0 && !item.counts.review && !item.counts.inProgress && !item.counts.notStarted)) return
  return { sentence: sentence.replace(/\{(\w+)\}/g, (_, key: keyof Evidence['values']) => String(input.values[key])), ids }
}

function generate(command: string, input: Evidence) {
  return new Promise<unknown>((resolve, reject) => {
    const child = execFile(command, [], {
      cwd: '/', env: {}, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      if (error) return reject(error)
      try { resolve(JSON.parse(stdout)) } catch { resolve(undefined) }
    })
    // Wait for the process to exit even if it closes stdin early.
    child.stdin?.on('error', () => child.kill('SIGKILL'))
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
    .map(epic => [epic.id, scope.depth !== 'initiative' && epic.title,
      epic.tasks.map(task => [task.id, task.status, task.resolvedAt,
        scope.depth === 'task' && task.title]).sort()]).sort()
  const scopeKey = hash([partition, group.id, selected === 'all' ? selected : [...selected].sort(), scope.depth,
    scope.trend])
  const revision = hash([scopeKey, group.name, membership, input, group.sentence])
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
    else group.update = { revision, kind: edit ? 'owner' : draft ? 'draft' : 'computed' }
    return !!command && !source.stale && !edit && !draft && input.items.length > 0 &&
      (stored === undefined || retryDue(stored) || pending.has(path))
  }

  function matches(latest: ExecutiveReport) {
    if (latest.stale || latest.siteId !== source.siteId || latest.projectId !== source.projectId) return false
    const visible = projectView(latest, scope, false).report.initiatives.find(row => row.id === group.id)
    return visible && sentenceFor(directory, partition, latest, scope, visible).revision === revision
  }

  function draft(current: () => Promise<ExecutiveReport>) {
    if (!command || pending.has(path)) return
    const run = async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (!matches(await current())) return
      // Claim each attempt once, including across restarts and racing opens.
      const file = path + '.draft'
      const release = await acquireLock(file)
      let retry: boolean
      try {
        const stored = await read(file)
        retry = retryDue(stored)
        if (stored !== undefined && !retry) return
        await save(file, null)
      } finally { await release() }
      let answer: unknown
      try { answer = await generate(command, input) }
      catch {
        if (!retry) await save(file, { retryAt: Date.now() + 30 * 60_000 })
        return
      }
      if (!validateDraft(answer, input)) return
      if (matches(await current())) await save(file, answer)
    }
    queue = queue.then(run).catch(() => {}).finally(() => { pending.delete(path) })
    pending.set(path, queue)
  }

  return { revision, apply, draft, matches, wait: () => pending.get(path),
    async edit(text: string) {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const release = await acquireLock(ownerPath)
      try { await save(ownerPath, { revision, text, observedAt: source.observedAt }) }
      finally { await release() }
    } }
}
