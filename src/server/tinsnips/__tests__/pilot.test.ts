import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { tinsnipsCardOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { startPilot } from '../pilot'

it('serves six isolated formats with generated media and an owner-only page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-pilot-'))
  await writeFile(join(root, 'tinsnips.html'), '<title>Sample</title>')
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] } }))
  const server = await startPilot(root, 0, undefined, root)
  try {
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const headers = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1' }
    expect((await fetch(url)).status).toBe(403)
    for (const path of ['/', '/tinsnips.html']) {
      expect((await fetch(url + path, { headers })).url).toBe(url + '/tinsnips.html?scope=live')
      expect((await fetch(url + path + '?scope=isolated', { headers })).url).toBe(url + '/tinsnips.html?scope=isolated')
    }
    const live = tinsnipsQueueOkSchema.parse(await (await fetch(url + '/api/tinsnips/queue', { headers })).json()).data
    expect(live.scope).toBe('live')
    expect(live.cards).toHaveLength(0)
    const queue = tinsnipsQueueOkSchema.parse(await (await fetch(url + '/api/tinsnips/queue?scope=isolated', { headers })).json()).data
    expect(queue.scope).toBe('isolated')
    expect(queue.live_actions_enabled).toBe(true)
    const comparison = queue.cards.find(row => row.card_key === 'DEMO-201')
    expect(comparison).toBeDefined()
    const formats = new Set<string>()
    for (const row of queue.cards) {
      const response = await fetch(url + '/api/tinsnips/card/' + row.card_key + '?scope=isolated', { headers })
      const card = tinsnipsCardOkSchema.parse(await response.json()).data
      for (const chapter of card.presentation!.chapters) for (const block of chapter.blocks) formats.add(block.format)
      if (row === comparison) {
        for (const media of card.media) {
          const bytes = await fetch(url + media.media_url, { headers: { ...headers, Range: 'bytes=0-15' } })
          expect(bytes.status).toBe(206)
          expect((await bytes.arrayBuffer()).byteLength).toBe(16)
        }
        expect(card.media).toHaveLength(3)
      }
    }
    expect(formats.size).toBe(6)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

it('keeps the live queue open when sample media cannot be created', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-demo-'))
  await writeFile(join(root, 'tinsnips.html'), '<title>Demo</title>')
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] } }))
  await mkdir(join(root, 'tinsnips', 'isolated'), { recursive: true })
  await writeFile(join(root, 'tinsnips', 'isolated', 'media'), '')
  const server = await startPilot(root, 0, undefined, root)
  try {
    const queue = async (scope: string) => {
      const response = await fetch('http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/queue?scope=' + scope,
        { headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1' } })
      return tinsnipsQueueOkSchema.parse(await response.json()).data
    }
    expect((await queue('isolated')).coverage.reason).toMatch(/sample media/i)
    const live = await queue('live')
    expect(live.scope).toBe('live')
    expect(live.cards).toEqual([])
    expect(live.coverage.complete).toBe(true)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
