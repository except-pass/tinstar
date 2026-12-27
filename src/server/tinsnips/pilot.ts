import { createServer } from 'node:http'
import { existsSync, createReadStream, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createSamples } from './samples'
import { seedOriginAllowlist } from '../api/originAllowlist'
import { decideStaticServe } from '../staticServe'
import { getConfigRoot } from '../configRoot'
import { authorizeTinsnipsOwner, originAllowed } from './identity'
import { TinsnipsApi } from './api'
import { loadTinsnipsConfig } from './config'
import { TinsnipsStore, tinsnipsStorePath } from './store'
import { configuredSource, RemoteTinStarSource } from './source'
import { importVerdicts } from './import'
import { openTestCopy, testPage } from './testCopy'
import { refreshSavedResults } from './savedResults'

export async function startPilot(page: string, port: number, results?: string, root = getConfigRoot(), fetcher?: typeof fetch) {
  if (!existsSync(join(page, 'tinsnips.html'))) throw new Error('Point --page at the built folder containing tinsnips.html.')
  const config = await loadTinsnipsConfig(root)
  if (!config.ownerLogins.length) throw new Error('Configure ask.ownerLogins before starting the private pilot.')
  const copy = openTestCopy(config, root, fetcher)
  const live = new TinsnipsStore(tinsnipsStorePath(root))
  const isolated = new TinsnipsStore(join(root, 'tinsnips', 'isolated.sqlite'))
  const source = copy?.source ?? configuredSource(config)
  const savedReviews = Boolean(copy) || source instanceof RemoteTinStarSource
  let ready: Promise<TinsnipsApi>
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (req.url?.startsWith('/api/') && await (await ready).handle(req, res)) return
      if (!originAllowed(req) || !await authorizeTinsnipsOwner(req, root)) {
        res.writeHead(403).end('Signed-in owner required.')
        return
      }
      const url = new URL(req.url ?? '/', 'http://local')
      if (url.pathname === '/' || (url.pathname === '/tinsnips.html' && !url.searchParams.has('scope'))) {
        if (!url.searchParams.has('scope')) url.searchParams.set('scope', config.source === 'isolated' ? 'isolated' : 'live')
        res.writeHead(302, { Location: '/tinsnips.html' + url.search }).end()
        return
      }
      const file = decideStaticServe(url.pathname, page, existsSync)
      if (file.kind !== 'file' || !(url.pathname === '/tinsnips.html' || url.pathname.startsWith('/assets/'))) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'Content-Type': file.mime, 'X-Content-Type-Options': 'nosniff' })
      if (copy && url.pathname === '/tinsnips.html') {
        res.end(testPage(readFileSync(file.filePath, 'utf8')))
        return
      }
      createReadStream(file.filePath).on('error', () => res.destroy()).pipe(res)
    } catch { if (res.headersSent) res.destroy(); else res.writeHead(500).end('The private page could not be opened.') }
  })
  server.once('close', () => { live.close(); isolated.close() })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      seedOriginAllowlist((server.address() as { port: number }).port)
      resolve()
    })
  })
  const pollMs = 120_000
  let pilotTimer: ReturnType<typeof setInterval> | null = null
  let apiRef: TinsnipsApi | null = null
  // Serve the page immediately. Only API requests need the local records to be ready.
  ready = (async () => {
    if (results && savedReviews) console.info('Saved reviews', await importVerdicts(results, live))
    else await refreshSavedResults(live, root).catch(() => {})
    const sample = createSamples(root, isolated)
    const api = new TinsnipsApi(source, sample, live, root, isolated, undefined, { test: copy?.identity })
    apiRef = api
    if (savedReviews && live.db.prepare('SELECT 1 FROM verdicts LIMIT 1').get()) {
      void api.resumeClips().catch(() => console.error('Could not resume saved review clips.'))
    }
    if (api.intake) {
      void api.refreshIntakeFromBoard()
      pilotTimer = setInterval(() => {
        void api.refreshIntakeFromBoard()
      }, pollMs)
      pilotTimer.unref?.()
    }
    return api
  })()
  server.once('close', () => {
    if (pilotTimer) clearInterval(pilotTimer)
    apiRef?.intake?.stop()
  })
  try {
    await ready
    return server
  } catch (error) {
    server.close()
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    page: { type: 'string', default: 'dist/client' }, port: { type: 'string', default: '8454' }, results: { type: 'string' },
  } })
  const server = await startPilot(resolve(values.page), Number(values.port), values.results)
  console.info('Private TinSnips listening on loopback port', (server.address() as { port: number }).port)
}
