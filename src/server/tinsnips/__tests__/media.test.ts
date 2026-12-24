import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../../shared/tinsnipsApi.fixture'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { jiraAttachmentMaxBytes, tinsnipsMediaMaxBytes } from '../../reconciliation/jiraWorkRules'
import { TinsnipsApi } from '../api'
import { MemoryCardSource } from '../source'
import { TinsnipsStore } from '../store'

const roots: string[] = []
const servers: Server[] = []
const stores: TinsnipsStore[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function startApi() {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-media-'))
  roots.push(root)
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo-owner'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: false },
  }))
  const store = new TinsnipsStore(join(root, 'tinsnips.sqlite'))
  stores.push(store)
  const packets = TINSNIPS_API_FIXTURE_V1.cards.map(card => card.packet)
  const api = new TinsnipsApi(
    new MemoryCardSource('live', packets),
    new MemoryCardSource('isolated', packets),
    store,
    root,
  )
  const server = createServer((req, res) => {
    void api.handle(req, res).then(handled => {
      if (!handled) { res.writeHead(404); res.end() }
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  seedOriginAllowlist(port)
  return `http://127.0.0.1:${port}`
}

const ownerHeaders = {
  'Tailscale-User-Login': 'demo-owner',
  'X-Tinstar-UI': '1',
}

describe('TinSnips media', () => {
  it('keeps the existing 10 MB attachment read and uses a separate playback cap', () => {
    expect(jiraAttachmentMaxBytes).toBe(10 * 1024 * 1024)
    expect(tinsnipsMediaMaxBytes).toBeGreaterThan(jiraAttachmentMaxBytes)
  })

  it('rechecks access at playback and serves range requests without caching', async () => {
    const base = await startApi()
    const full = await fetch(`${base}/api/tinsnips/media/DEMO-202/ev-202-1?scope=isolated`, { headers: ownerHeaders })
    expect(full.status).toBe(200)
    expect(full.headers.get('cache-control')).toBe('no-store')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(full.headers.get('x-content-type-options')).toBe('nosniff')
    const ranged = await fetch(`${base}/api/tinsnips/media/DEMO-202/ev-202-1?scope=isolated`, {
      headers: { ...ownerHeaders, Range: 'bytes=0-7' },
    })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get('content-range')).toMatch(/^bytes 0-7\//)
    expect((await ranged.arrayBuffer()).byteLength).toBe(8)
    const head = await fetch(`${base}/api/tinsnips/media/DEMO-202/ev-202-1?scope=isolated`, {
      method: 'HEAD',
      headers: ownerHeaders,
    })
    expect(head.status).toBe(200)
    expect(head.headers.get('cache-control')).toBe('no-store')
    expect(await head.arrayBuffer()).toEqual(new ArrayBuffer(0))
  })

  it('plays media for the owner without the UI handshake header', async () => {
    const base = await startApi()
    const response = await fetch(`${base}/api/tinsnips/media/DEMO-202/ev-202-1?scope=isolated`, {
      headers: { 'Tailscale-User-Login': 'demo-owner' },
    })
    expect(response.status).toBe(200)
  })

  it('downloads an HTML attachment instead of serving it inline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-media-html-'))
    roots.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['demo-owner'], bridgeToken: 'x'.repeat(32) },
      tinsnips: { liveActions: false },
    }))
    const store = new TinsnipsStore(join(root, 'tinsnips.sqlite'))
    stores.push(store)
    const packets = TINSNIPS_API_FIXTURE_V1.cards.map(card => card.packet)
    const api = new TinsnipsApi(
      new MemoryCardSource('live', packets),
      new MemoryCardSource('isolated', packets, 'Isolated review record', {}, {
        'DEMO-202:ev-202-1': Buffer.from('<html><body>sample</body></html>'),
      }, {
        'DEMO-202:ev-202-1': 'text/html',
      }),
      store,
      root,
    )
    const server = createServer((req, res) => {
      void api.handle(req, res).then(handled => {
        if (!handled) { res.writeHead(404); res.end() }
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    seedOriginAllowlist(port)
    const response = await fetch(`http://127.0.0.1:${port}/api/tinsnips/media/DEMO-202/ev-202-1?scope=isolated`, {
      headers: { 'Tailscale-User-Login': 'demo-owner' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
  })

  it('keeps an inaccessible source closed', async () => {
    const base = await startApi()
    const response = await fetch(`${base}/api/tinsnips/media/DEMO-206/ev-206-1?scope=isolated`, { headers: ownerHeaders })
    expect(response.status).toBe(403)
    const body = await response.json() as { error: { message: string } }
    expect(body.error.message).toMatch(/cannot be opened|refused|inaccessible|closed/i)
  })
})
