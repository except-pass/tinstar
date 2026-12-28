import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import type { ExecutiveReport } from '../../shared/executiveReport'
import { presets, presetNames, type SavedView } from '../../shared/executiveViews'
import { getConfigRoot } from '../configRoot'
import { acquireLock } from '../infra/lock'
import { fail, ok } from '../api/envelope'
import { readBody } from '../api/readBody'
import { currentOriginAllowlist } from '../api/originAllowlist'
import { resolveCorsHeaders } from '../api/cors'
import { projectView } from './projectView'

const key = z.string().min(1)
const group = z.object({
  id: key,
  epics: z.union([z.literal('all'), z.array(key).nonempty().refine(ids => new Set(ids).size === ids.length)]),
})
const scope = z.object({
  name: z.string().trim().min(1),
  groups: z.array(group).nonempty().refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  depth: z.enum(['initiative', 'epic', 'task']),
  trend: z.boolean(),
})
const version = z.object({ id: z.string().uuid(), revision: z.number().int().positive() })
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('editor') }),
  z.object({ action: z.literal('catalog') }),
  z.object({ action: z.literal('preset'), name: z.enum(presetNames), present: z.boolean(), refresh: z.boolean() }),
  z.object({ action: z.literal('open'), id: key, present: z.boolean(), refresh: z.boolean() }),
  z.object({ action: z.literal('project'), scope, present: z.boolean(), refresh: z.boolean() }),
  z.object({ action: z.literal('save'), scope, previous: version.optional() }),
  version.extend({ action: z.literal('delete') }),
])

async function readViews(path: string): Promise<SavedView[]> {
  try { return z.array(scope.merge(version)).parse(JSON.parse(await readFile(path, 'utf8'))) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

interface Sources {
  authorizePulls?: (req: IncomingMessage) => Promise<boolean>
  jiraWork?: { readonly accessRevision?: number; executiveReport?(refresh: boolean): Promise<ExecutiveReport> }
}

export async function handleExecutiveViews(sources: Sources, req: IncomingMessage, res: ServerResponse, root = getConfigRoot()) {
  if (req.url?.split('?')[0] !== '/api/executive-views') return false
  const allowlist = currentOriginAllowlist()
  const origin = req.headers.origin
  const opts = { headers: { ...resolveCorsHeaders({ origin, allowlist }), 'Cache-Control': 'no-store',
    'Access-Control-Allow-Headers': 'Content-Type, X-Tinstar-UI', Vary: 'Origin, Tailscale-User-Login' } }
  if (origin && !allowlist.includes(origin)) return fail(res, 'FORBIDDEN', 'Origin not allowed.', opts)
  if (req.method === 'OPTIONS') { res.writeHead(204, opts.headers); res.end(); return true }
  const login = req.headers['tailscale-user-login']
  // The same loopback proxy and owner allowlist protect the source report.
  if (!login || typeof login !== 'string' || !await sources.authorizePulls?.(req)) {
    return fail(res, 'OWNER_AUTH_REQUIRED', 'Private views require owner access.', opts)
  }
  if (req.method !== 'POST' || req.headers['x-tinstar-ui'] !== '1') return fail(res, 'BAD_REQUEST', 'Use the view editor.', opts)
  let input: z.infer<typeof command>
  try { input = command.parse(JSON.parse(await readBody(req))) }
  catch { return fail(res, 'INVALID_PARAMS', 'Enter a name and select at least one initiative or epic.', opts) }

  if (!sources.jiraWork?.executiveReport) return fail(res, 'CONFIG_UNAVAILABLE', 'Work project unavailable.', opts)
  let source: ExecutiveReport
  try { source = await sources.jiraWork.executiveReport('refresh' in input && input.refresh) }
  catch { return fail(res, 'BACKEND_UNAVAILABLE', 'No verified report available.', opts) }

  // A fixed filename per owner and workspace keeps logins and site IDs out of paths.
  const partition = createHash('sha256').update(JSON.stringify([source.siteId, source.projectId, login])).digest('hex')
  const directory = join(root, 'executive-views')
  const path = join(directory, partition + '.json')
  const missing = () => fail(res, 'NOT_FOUND', 'Private view unavailable.', opts)
  try {
    if (input.action === 'catalog' || input.action === 'editor') {
      const catalog = source.initiatives.map(({ id, name, executive, product, epics }) => ({
        id, name, executive, product, epics: epics.map(({ id, key, title, mapping }) => ({ id, key, title, mapping })),
      }))
      return ok(res, input.action === 'editor' ? { catalog, views: await readViews(path) } : catalog, opts)
    }
    if (input.action === 'preset') {
      const selected = presets(source).find(view => view.name === input.name)!
      return ok(res, { ...projectView(source, selected, input.present), scope: selected }, opts)
    }
    if (input.action === 'open' || input.action === 'project') {
      const view = input.action === 'open' ? (await readViews(path)).find(item => item.id === input.id) : input.scope
      if (!view) return missing()
      const result = projectView(source, view, input.present)
      if (!result.report.initiatives.length) return missing()
      return ok(res, input.action === 'open' ? { ...result, view } : result, opts)
    }

    await mkdir(directory, { recursive: true, mode: 0o700 })
    const release = await acquireLock(path)
    try {
      const views = await readViews(path)
      const previous = input.action === 'delete' ? input : input.previous
      const existing = views.find(item => item.id === previous?.id)
      if (previous && !existing) return missing()
      if (existing && existing.revision !== previous?.revision) {
        return fail(res, 'CONFLICT', 'This view changed. Reopen it or save your edits as a copy.', opts)
      }
      const next = views.filter(item => item !== existing)
      let saved: SavedView | null = null
      if (input.action === 'save') {
        const names = [...presetNames, ...next.map(item => item.name)]
        if (names.some(name => name.toLowerCase() === input.scope.name.toLowerCase())) {
          return fail(res, 'CONFLICT', 'Choose a different view name.', opts)
        }
        if (!projectView(source, input.scope, false).report.initiatives.length) return missing()
        saved = { ...input.scope, id: existing?.id ?? randomUUID(), revision: (existing?.revision ?? 0) + 1 }
        next.push(saved)
      }
      const temp = path + '.' + randomUUID()
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600 })
        await rename(temp, path)
      } finally { await rm(temp, { force: true }) }
      return ok(res, saved, opts)
    } finally { await release() }
  } catch { return fail(res, 'INTERNAL', 'Could not read or save private views.', opts) }
}
