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

test('real touch taps accept immediately across single and topic review while double taps at 60, 150 and 300 ms accept once', async ({ page }) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false } })
  const approved: string[] = []
  const singles = Array.from({ length: 8 }, (_, i) => ({
    ...fixture.queue.cards[0]!,
    card_key: `DEMO-S${i + 1}`,
    card_title: `Single item ${i + 1}`,
    review_cycle_id: `rc-s-${i + 1}`,
    packet_version: `pkt-s-${i + 1}`,
    live_action_allowed: true,
    owner_note: { asked_for: 'Check layout.', got: `Single item ${i + 1} fits.`, question: 'Accept this?', more: 'Phone view.' },
  }))
  const topics = Array.from({ length: 4 }, (_, i) => ({
    name: `Topic ${i + 1}`,
    cards: [{
      ...fixture.queue.cards[0]!,
      card_key: `DEMO-T${i + 1}`,
      card_title: `Topic card ${i + 1}`,
      title: `Topic card ${i + 1}`,
      line: `Topic line ${i + 1}`,
      destination: 'Done',
      live_action_allowed: true,
      review_cycle_id: `rc-t-${i + 1}`,
      packet_version: `pkt-t-${i + 1}`,
    }],
  }))
  const queue = {
    ...fixture.queue,
    scope: 'isolated',
    live_actions_enabled: true,
    live_actions_notice: null,
    counts: { needs_input: singles.length, recommended: topics.length, gathering: 0 },
    cards: singles,
    topics,
  }
  const selections = new Map<string, string[]>()
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/queue')) return route.fulfill({ json: { ok: true, data: queue } })
    if (url.pathname.endsWith('/feedback')) return route.fulfill({ json: { ok: true, data: { entries: [] } } })
    if (url.pathname.includes('/card/')) {
      const key = decodeURIComponent(url.pathname.split('/card/')[1]!)
      const detail = structuredClone(fixture.cards[0]!)
      detail.packet.card_key = key
      const row = singles.find(c => c.card_key === key)
      detail.packet.card_title = row?.card_title ?? key
      detail.packet.review_cycle_id = row?.review_cycle_id ?? `rc-${key}`
      detail.packet.packet_version = row?.packet_version ?? `pkt-${key}`
      detail.live_actions_enabled = true
      detail.destination = 'Done'
      return route.fulfill({ json: { ok: true, data: detail } })
    }
    if (url.pathname.endsWith('/selection')) {
      const body = JSON.parse(route.request().postData() ?? '{}') as { operation_id: string; items: Array<{ card_key: string; packet_version: string; verdict_at?: string | null; question?: string | null; result_version?: string; text_version?: string }> }
      const selId = `sel-${body.operation_id}`
      selections.set(selId, body.items.map(i => i.card_key))
      return route.fulfill({
        json: {
          ok: true,
          data: {
            selection_id: selId,
            scope: 'isolated',
            snapshot_id: queue.snapshot_id,
            filter: null,
            recorded_at: '2026-12-29T00:00:00Z',
            items: body.items.map(i => {
              const single = singles.find(s => s.card_key === i.card_key)
              const topic = topics.flatMap(t => t.cards).find(t => t.card_key === i.card_key)
              return {
                ...i,
                review_cycle_id: single?.review_cycle_id ?? topic?.review_cycle_id ?? `rc-${i.card_key}`,
                contract_version: null,
                build_revision: 'rev-1',
                verb: 'Accept Final',
                destination: 'Done',
              }
            }),
            destinations: body.items.map(i => ({ card_key: i.card_key, verb: 'Accept Final', destination: 'Done' })),
            refused: [],
          },
        },
      })
    }
    if (url.pathname.includes('/operation/')) return route.fulfill({ status: 404 })
    if (url.pathname.endsWith('/approve')) {
      const body = JSON.parse(route.request().postData() ?? '{}') as { operation_id: string; selection_id: string }
      const keys = selections.get(body.selection_id) ?? []
      approved.push(...keys)
      return route.fulfill({
        json: {
          ok: true,
          data: {
            operation_id: body.operation_id,
            kind: 'approve',
            selection_id: body.selection_id,
            approved_by: 'demo',
            recommended_by: 'Inspector',
            recorded_at: '2026-12-29T00:00:00Z',
            reconciled: true,
            live_write: false,
            approval: null,
            skip: null,
            review: null,
            items: keys.map(k => ({
              card_key: k, card_title: k, question: null, approval_text: null,
              result: 'accepted', reason: null, receipt: 'done', destination: 'Done', read_back_at: '2026-12-29T00:00:00Z',
            })),
          },
        },
      })
    }
    return route.fulfill({ json: { ok: true } })
  })
  try {
    await server.listen()
    await page.goto(server.resolvedUrls!.local[0] + 'tinsnips.html?scope=isolated')
    // Topic review: immediate deliberate tap at another place works at once; double tap at 150ms accepts only 1 topic.
    const acceptTopic = page.getByRole('button', { name: 'Accept 1 card' })
    await expect(acceptTopic).toBeEnabled()
    const tBox = (await acceptTopic.boundingBox())!
    await page.touchscreen.tap(tBox.x + 20, tBox.y + tBox.height / 2)
    await expect(page.getByText('Topic line 2')).toBeVisible()
    await expect(acceptTopic).toBeEnabled()
    await page.waitForTimeout(150)
    await page.touchscreen.tap(tBox.x + 20, tBox.y + tBox.height / 2)
    await expect(page.getByText('Topic line 2')).toBeVisible()
    // Deliberate tap at another spot on the button counts at once without waiting 650ms.
    const tBox2 = (await acceptTopic.boundingBox())!
    await page.touchscreen.tap(tBox2.x + tBox2.width - 20, tBox2.y + tBox2.height / 2)
    await expect(page.getByText('Topic line 3')).toBeVisible()

    // Single review: double taps at 60, 150, 300 ms accept only one card; different-spot tap and keyboard work at once.
    await page.getByRole('button', { name: /^Individual/ }).tap()
    await page.getByRole('button', { name: /Single item 1/ }).tap()
    await expect(page.getByRole('dialog', { name: 'Single item 1' })).toBeVisible()
    for (const [idx, gap] of [60, 150, 300].entries()) {
      const expectedBefore = `Single item ${idx + 1}`
      const expectedAfter = `Single item ${idx + 2}`
      await expect(page.getByRole('dialog', { name: expectedBefore })).toBeVisible()
      const btn = page.getByRole('button', { name: 'Accept card' })
      await expect(btn).toBeEnabled()
      const box = (await btn.boundingBox())!
      const tapX = box.x + (idx % 2 === 0 ? 18 : box.width - 18)
      const tapY = box.y + box.height / 2
      const firstTapAt = Date.now()
      await page.touchscreen.tap(tapX, tapY)
      const remaining = gap - (Date.now() - firstTapAt)
      if (remaining > 0) await page.waitForTimeout(remaining)
      await page.touchscreen.tap(tapX, tapY)
      // Must still be on expectedAfter after the double-tap guard dropped the second tap.
      await expect(page.getByRole('dialog', { name: expectedAfter })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Accept card' })).toBeEnabled()
      await page.waitForTimeout(370)
    }
    // Keyboard press on Accept card works at once, and holding Enter accepts only one card.
    const btnNow = page.getByRole('button', { name: 'Accept card' })
    await btnNow.focus()
    await page.keyboard.down('Enter')
    await expect(page.getByRole('dialog', { name: 'Single item 5' })).toBeVisible()
    // Keep Enter held while focusing the next Accept card button past the key-repeat delay.
    await page.getByRole('button', { name: 'Accept card' }).focus()
    await page.waitForTimeout(750)
    await expect(page.getByRole('dialog', { name: 'Single item 5' })).toBeVisible()
    await page.keyboard.up('Enter')
    // A separate Enter press after releasing works at once.
    await page.getByRole('button', { name: 'Accept card' }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog', { name: 'Single item 6' })).toBeVisible()
    // Immediate deliberate tap at a different spot (< 50ms after appearing) accepts at once.
    const box6 = (await page.getByRole('button', { name: 'Accept card' }).boundingBox())!
    await page.touchscreen.tap(box6.x + box6.width - 18, box6.y + box6.height / 2)
    await expect(page.getByRole('dialog', { name: 'Single item 7' })).toBeVisible()
    await expect.poll(() => approved.length).toBe(8)
  } finally {
    await server.close()
  }
})
