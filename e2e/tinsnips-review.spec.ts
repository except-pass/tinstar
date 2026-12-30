import { expect, test } from '@playwright/test'
import { createServer } from 'vite'
import { execFileSync } from 'node:child_process'
import ffmpeg from 'ffmpeg-static'
import { emptyFeedback } from '../src/shared/snipFeedback'
import { SnapshotKeeper } from '../src/server/tinsnips/snapshot'
import { MemoryCardSource } from '../src/server/tinsnips/source'
import { intakeVersionKey, TinsnipsStore } from '../src/server/tinsnips/store'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../src/shared/tinsnipsApi.fixture'

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

test('a generated portrait chapter fills the phone viewer without revealing the result before speech', async ({ page }) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false } })
  const detail = structuredClone(fixture.cards[0]!)
  const chapter = detail.chapters[0]!
  chapter.original_url = null
  chapter.original_start_s = null
  chapter.captions = [{ start_s: 0.28, end_s: 1, text: 'Saving changes.' }]
  chapter.narration_cues = []
  detail.media = []
  const clip = execFileSync(ffmpeg!, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=s=720x768:r=2:d=2', '-c:v', 'libvpx', '-f', 'webm', 'pipe:1',
  ])
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === chapter.media_url) return route.fulfill({ contentType: 'video/webm', body: clip })
    if (path.endsWith('/queue')) return route.fulfill({ json: { ok: true, data: fixture.queue } })
    if (path.endsWith('/card/' + detail.packet.card_key)) return route.fulfill({ json: { ok: true, data: detail } })
    return route.fulfill({ status: 404 })
  })
  try {
    await server.listen()
    await page.goto(server.resolvedUrls!.local[0] + 'tinsnips.html?scope=isolated')
    await page.getByRole('button', { name: detail.packet.card_title }).click()
    const viewer = page.locator('.viewer.clip')
    const film = viewer.locator('video')
    await expect(film).toHaveClass('tall')
    await expect(viewer.locator('.caption-room')).toBeEmpty()
    // With object-fit: contain the video element can be full width while the picture is letterboxed.
    const pictureWidth = await film.evaluate((video: HTMLVideoElement) => Math.min(video.clientWidth,
      video.clientHeight * video.videoWidth / video.videoHeight))
    expect(pictureWidth).toBeCloseTo(await viewer.evaluate(element => element.clientWidth), 0)
  } finally {
    await server.close()
  }
})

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

test('phone taps advance single and topic review during slow approvals and Send Back double taps never accept', async ({ page }) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false } })
  const approved: string[] = []
  const sentBack: string[] = []
  const singles = Array.from({ length: 12 }, (_, i) => ({
    ...fixture.queue.cards[0]!,
    card_key: `DEMO-S${i + 1}`,
    card_title: `Single item ${i + 1}`,
    review_cycle_id: `rc-s-${i + 1}`,
    packet_version: `pkt-s-${i + 1}`,
    live_action_allowed: true,
    owner_note: { asked_for: 'Check layout.', got: `Single item ${i + 1} fits.`, question: 'Accept this?', more: 'Phone view.' },
  }))
  const topics = Array.from({ length: 12 }, (_, i) => ({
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
    if (url.pathname.endsWith('/feedback')) return route.fulfill({ json: { ok: true, data: emptyFeedback } })
    if (url.pathname.includes('/card/')) {
      const key = decodeURIComponent(url.pathname.split('/card/')[1]!)
      const detail = structuredClone(fixture.cards[0]!)
      detail.packet.card_key = key
      const row = singles.find(c => c.card_key === key)
      detail.packet.card_title = row?.card_title ?? key
      detail.packet.review_cycle_id = row?.review_cycle_id ?? `rc-${key}`
      detail.packet.packet_version = row?.packet_version ?? `pkt-${key}`
      if (detail.verdict) {
        detail.verdict.review_cycle_id = detail.packet.review_cycle_id
        detail.verdict.packet_version = detail.packet.packet_version
      }
      detail.owner_note = row?.owner_note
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
    const skip = url.pathname.endsWith('/skip')
    if (skip || url.pathname.endsWith('/approve')) {
      const body = route.request().postDataJSON()
      const keys: string[] = skip ? [body.card_key] : selections.get(body.selection_id) ?? []
      if (skip) {
        if (body.path === 'request_changes') sentBack.push(...keys)
      } else {
        await new Promise(resolve => setTimeout(resolve, 5000))
        approved.push(...keys)
      }
      return route.fulfill({
        json: {
          ok: true,
          data: {
            operation_id: body.operation_id,
            kind: skip ? 'skip' : 'approve',
            selection_id: body.selection_id ?? null,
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
              result: skip ? 'skipped' : 'accepted', reason: null, receipt: 'done', destination: 'Done', read_back_at: '2026-12-29T00:00:00Z',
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
    const topicButton = page.getByRole('button', { name: 'Accept 1 card' })
    await expect(topicButton).toBeEnabled()
    const topicHeader = (index: number) => page.getByRole('button', { name: new RegExp(`^Topic ${index} `) })
    await topicHeader(12).press('Enter')
    await page.getByRole('button', { name: 'Rate summary DEMO-T12' }).press('Enter')
    const rating = page.getByRole('group', { name: 'Was this a good Snip?' })
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    const collapsed = (await topicButton.boundingBox())!
    await rating.getByRole('button', { name: 'Thumbs down' }).press('Enter')
    const dismiss = rating.getByRole('button', { name: 'Dismiss' })
    const point = await dismiss.evaluate((button, y) => {
      const rect = button.getBoundingClientRect()
      window.scrollBy(0, rect.top + rect.height / 2 - y)
      return { x: rect.left + rect.width / 2, y }
    }, collapsed.y + collapsed.height / 2)
    expect(await dismiss.evaluate((button, p) => button.contains(document.elementFromPoint(p.x, p.y)), point)).toBe(true)
    await page.touchscreen.tap(point.x, point.y)
    await page.touchscreen.tap(point.x, point.y)
    await expect(dismiss).toBeHidden()
    expect(await topicButton.evaluate((button, p) => button.contains(document.elementFromPoint(p.x, p.y)), point)).toBe(true)
    await expect(topicHeader(12)).toHaveAttribute('aria-expanded', 'true')
    expect(selections.size).toBe(0)
    await topicHeader(1).press('Enter')
    await page.evaluate(() => window.scrollTo(0, 0))
    const header = (await topicHeader(1).boundingBox())!
    const topicBox = (await topicButton.boundingBox())!
    const topicPoint = { x: topicBox.x + topicBox.width / 2, y: header.y + header.height / 2 }
    for (let i = 1; i <= 3; i++) {
      if (i > 1) await page.waitForTimeout(400)
      await topicButton.evaluate((button, y) => {
        const rect = button.getBoundingClientRect()
        window.scrollBy(0, rect.top + rect.height / 2 - y)
      }, topicPoint.y)
      await page.touchscreen.tap(topicPoint.x, topicPoint.y)
      if (i === 1) await page.touchscreen.tap(topicPoint.x, topicPoint.y)
      await expect(topicHeader(i + 1)).toHaveAttribute('aria-expanded', 'true')
      expect(await topicHeader(i + 1).evaluate((button, point) =>
        button.contains(document.elementFromPoint(point.x, point.y)), topicPoint)).toBe(true)
      await expect(page.getByText(`Topic line ${i + 1}`)).toBeVisible()
      await expect(topicButton).toBeEnabled()
    }
    const topicIds = ['DEMO-T1', 'DEMO-T2', 'DEMO-T3']
    await expect.poll(() => [...approved].sort(), { timeout: 15_000 }).toEqual(topicIds)

    await page.getByRole('button', { name: /^Individual/ }).tap()
    const lastRow = page.getByRole('button', { name: /Single item 12/ })
    await lastRow.press('Enter')
    const accept = page.getByRole('button', { name: 'Accept card' })
    await expect(accept).toBeEnabled()
    const box = (await accept.boundingBox())!
    const rowPoint = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    await page.getByRole('button', { name: 'Close', exact: true }).press('Enter')
    await lastRow.evaluate((row, y) => {
      const rect = row.getBoundingClientRect()
      window.scrollBy(0, rect.top + rect.height / 2 - y)
    }, rowPoint.y)
    expect(await lastRow.evaluate((row, point) =>
      window.scrollY > 0 && row.contains(document.elementFromPoint(point.x, point.y)), rowPoint)).toBe(true)
    await page.touchscreen.tap(rowPoint.x, rowPoint.y)
    await page.touchscreen.tap(rowPoint.x, rowPoint.y)
    await expect(page.getByRole('dialog', { name: 'Single item 12' })).toBeVisible()
    expect(await accept.evaluate((button, point) =>
      button.contains(document.elementFromPoint(point.x, point.y)), rowPoint)).toBe(true)
    expect([...selections.values()].flat().sort()).toEqual(topicIds)
    await page.getByRole('button', { name: 'Close', exact: true }).press('Enter')
    await page.getByRole('button', { name: /Single item 1\b/ }).tap()
    await expect(accept).toBeEnabled()
    for (let i = 1; i <= 3; i++) {
      if (i > 1) await page.waitForTimeout(400)
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
      const next = page.getByRole('dialog', { name: `Single item ${i + 1}` })
      await expect(next).toBeVisible()
      await expect(next.getByText(`Single item ${i + 1} fits.`)).toBeVisible()
      await expect(accept).toBeEnabled()
    }
    const expected = ['DEMO-S1', 'DEMO-S2', 'DEMO-S3', ...topicIds]
    await expect.poll(() => [...approved].sort(), { timeout: 15_000 }).toEqual(expected)

    await page.getByRole('button', { name: 'Send Back' }).tap()
    await page.getByLabel('Review note').fill('Please check the layout.')
    const confirm = page.getByRole('dialog', { name: 'What should the team change?' }).getByRole('button', { name: 'Send Back' })
    const sendBox = (await confirm.boundingBox())!
    const x = Math.min(sendBox.x + sendBox.width, box.x + box.width) - 10
    const y = Math.min(sendBox.y + sendBox.height, box.y + box.height) - 10
    expect(x).toBeGreaterThan(Math.max(sendBox.x, box.x))
    expect(y).toBeGreaterThan(Math.max(sendBox.y, box.y))
    await page.touchscreen.tap(x, y)
    await page.touchscreen.tap(x, y)
    await expect(page.getByRole('dialog', { name: 'Single item 5' })).toBeVisible()
    await expect(accept).toBeEnabled()
    expect(await accept.evaluate((button, point) => button.contains(document.elementFromPoint(point.x, point.y)), { x, y })).toBe(true)
    await expect.poll(() => sentBack).toEqual(['DEMO-S4'])

    await accept.focus()
    await page.keyboard.down('Enter')
    await expect(page.getByRole('dialog', { name: 'Single item 6' })).toBeVisible()
    await accept.focus()
    await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    await expect(page.getByRole('dialog', { name: 'Single item 6' })).toBeVisible()
    await accept.press('Enter')
    await expect(page.getByRole('dialog', { name: 'Single item 7' })).toBeVisible()
    await expect.poll(() => [...approved].sort(), { timeout: 15_000 })
      .toEqual(['DEMO-S1', 'DEMO-S2', 'DEMO-S3', 'DEMO-S5', 'DEMO-S6', ...topicIds])
  } finally {
    await server.close()
  }
})
