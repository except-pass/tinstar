import { expect, test } from '@playwright/test'
import { createServer } from 'vite'
import { SnapshotKeeper } from '../src/server/tinsnips/snapshot'
import { MemoryCardSource } from '../src/server/tinsnips/source'
import { intakeVersionKey, TinsnipsStore } from '../src/server/tinsnips/store'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../src/shared/tinsnipsApi.fixture'

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

test('opens all twelve individual reviews while a picture is pending and after it fails', async ({ page }) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false } })
  const cards = Array.from({ length: 12 }, (_, i) => ({
    ...fixture.queue.cards[0]!,
    card_key: `DEMO-${i + 1}`,
    card_title: `Review sample layout ${i + 1}`,
    owner_note: { asked_for: 'Show the sample layout.', got: 'All sample tiles fit.', question: 'Accept this?', more: 'Checked on a phone.' },
    poster_url: i === 0 ? '/api/tinsnips/media/slow-picture' : null,
  }))
  const queue = {
    ...fixture.queue, cards, topics: [], refreshing: true, age_ms: 100, topics_reading: { done: 0, total: 0 },
    counts: { needs_input: cards.length, recommended: 0, gathering: 0 },
    coverage: { complete: true, expected: cards.length, read: cards.length, reason: null },
  }
  let release!: () => void
  const picture = new Promise<void>(resolve => { release = resolve })
  let finishDetail!: () => void
  const firstDetail = new Promise<void>(resolve => { finishDetail = resolve })
  const reads: number[] = []
  let waited = false
  let posterRequested = false
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/slow-picture')) {
      posterRequested = true
      await picture
      return route.fulfill({ status: 503 })
    }
    if (path.endsWith('/queue')) {
      if (route.request().method() === 'GET') {
        reads.push(Date.now())
        waited ||= new URL(route.request().url()).searchParams.has('wait')
      }
      return route.fulfill({ json: { ok: true, data: queue } })
    }
    const row = cards.find(card => path.endsWith('/card/' + card.card_key))
    if (!row) return route.fulfill({ status: 404 })
    if (row === cards[0]) await firstDetail
    const detail = structuredClone(fixture.cards[0]!)
    detail.packet.card_key = row.card_key
    detail.packet.card_title = row.card_title
    return route.fulfill({ json: { ok: true, data: detail } })
  })
  try {
    await server.listen()
    const firstCard = (url: URL) => url.pathname.endsWith('/card/' + cards[0]!.card_key)
    const prefetch = page.waitForRequest(request => {
      const url = new URL(request.url())
      return firstCard(url) && url.searchParams.get('prefetch') === '1'
    })
    const requested = page.waitForRequest('**/slow-picture')
    const failed = page.waitForResponse('**/slow-picture')
    await page.goto(server.resolvedUrls!.local[0] + 'tinsnips.html?scope=isolated', { waitUntil: 'domcontentloaded' })
    const rows = page.getByRole('button', { name: /Review sample layout/ })
    await expect(rows).toHaveCount(12, { timeout: 1000 })
    const cached = await page.evaluate(() => localStorage.getItem('tinsnips.queueCache.v1.sample'))
    expect(cached).toContain(cards[0]!.card_key)
    expect(cached).not.toContain('All sample tiles fit.')
    await prefetch
    const opening = page.waitForRequest(request => {
      const url = new URL(request.url())
      return firstCard(url) && !url.searchParams.has('prefetch')
    })
    for (const [index, card] of cards.entries()) {
      await rows.nth(index).click()
      if (index === 0) {
        await expect(page.getByText('All sample tiles fit.')).toBeVisible()
        await expect(page.getByRole('button', { name: 'Accept card' })).toHaveCount(0)
        await opening
        expect(posterRequested).toBe(false)
        finishDetail()
        await requested
      }
      const dialog = page.getByRole('dialog', { name: card.card_title, exact: true })
      await expect(dialog.locator('summary').filter({ hasText: /^more$/ })).toBeVisible()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      if (index === 5) {
        release()
        expect((await failed).status()).toBe(503)
      }
    }
    await page.getByRole('button', { name: /^Bulk/ }).click()
    await expect(page.getByText('Nothing to accept right now')).toBeVisible()
    await expect(page.getByText('Reading the review queue')).toHaveCount(0)
    const before = reads.length
    await expect.poll(() => reads.length, { timeout: 7000 }).toBeGreaterThanOrEqual(before + 2)
    expect(reads[before + 1]! - reads[before]!).toBeGreaterThanOrEqual(1500)
    expect(waited).toBe(false)
    await expect(page.getByText('Nothing to accept right now')).toBeVisible()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByText('Nothing to accept right now')).toBeVisible()
  } finally {
    finishDetail()
    release()
    await server.close()
  }
})

test('lists the other twelve placements while the first card never answers', async ({ page }) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false } })
  const store = new TinsnipsStore(':memory:')
  const template = fixture.cards[0]!
  const packets = Array.from({ length: 13 }, (_, index) => {
    const packet = {
      ...template.packet, card_key: `DEMO-${301 + index}`, card_title: `Placed review ${index + 1}`,
      review_cycle_id: `cycle-${index}`, packet_version: `packet-${index}`,
    }
    const verdict = { ...template.verdict!, review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version, placement: { place: 'individual' } }
    store.completeIntakeResult({ versionKey: intakeVersionKey(packet), packet, verdict, secondLook: null, inspectorTokens: null })
    return packet
  })
  const source = new MemoryCardSource('live', packets)
  const keeper = new SnapshotKeeper(store, () => true, undefined, process.cwd(), undefined, undefined, () => false)
  const read = source.readPacket.bind(source)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const started: string[] = []
  source.readPacket = async target => {
    started.push(target.key)
    if (target.key === packets[0]!.card_key) await held
    return read(target)
  }
  try {
    await page.route('**/api/**', async route => {
      if (!new URL(route.request().url()).pathname.endsWith('/queue')) return route.fulfill({ status: 404 })
      const { answer } = await keeper.queue(source)
      return route.fulfill({ json: { ok: true, data: answer } })
    })
    await server.listen()
    await page.goto(server.resolvedUrls!.local[0] + 'tinsnips.html', { waitUntil: 'domcontentloaded' })
    const rows = page.getByRole('button', { name: /Placed review/ })
    await expect(rows).toHaveCount(12)
    expect(started[0]).toBe(packets[0]!.card_key)
    for (const packet of packets.slice(1)) {
      await expect(page.getByRole('button', { name: new RegExp(packet.card_key + '\\b') })).toBeVisible()
    }
  } finally {
    release()
    await keeper.queue(source, { wait: true })
    store.close()
    await server.close()
  }
})
